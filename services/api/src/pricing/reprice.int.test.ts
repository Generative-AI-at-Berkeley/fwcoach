import { randomUUID } from 'node:crypto';

import { EventType, Harness } from '@fwcoach/contracts';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { rollupDay } from '../jobs/rollup-daily.js';
import { PriceKind, UnpricedReason } from './price-book.js';
import { loadSeed, type PriceSeed } from './seed.js';

const adminUrl = process.env['DATABASE_URL'];
const apiUrl = process.env['APP_DATABASE_URL'];

// Rebuilding a day replaces every row of that day, so this file keeps to
// days no other integration test rolls up: 250 or more days ago. price_book is
// insert-only, so the Kiro credit rate an earlier run added is still there and
// would price DAY. beforeAll moves the days back past any such leftover.
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
let DAY = '';
let DAY_BEFORE = '';
let DAY_AFTER = '';

const engineer = `synthetic-be4-${randomUUID()}`;
const device = `synthetic-be4-device-${randomUUID()}`;
const model = `model-${randomUUID()}`;
const unknownModel = `model-${randomUUID()}`;
const alias = `${model}-dated`;
const source = 'synthetic price list';
// A new price queues every rolled-up day it covers for a rebuild. Prices here
// end at DAY_AFTER so they never queue a day another test file owns.
let dated = { source, effectiveTo: '' };

const seed = (over: Partial<PriceSeed>): PriceSeed => ({
  retrievedOn: '2026-12-14',
  assumptions: [],
  tokenPrices: [],
  creditRates: [],
  gpuRates: [],
  aliases: [],
  ...over,
});

interface Fixture {
  day: string;
  harness: Harness;
  model?: string;
  tokens?: Record<string, number>;
  credits?: number;
}

const fixtures = (): Fixture[] => [
  { day: DAY, harness: Harness.ClaudeCode, model, tokens: { input: 1_000_000, output: 100_000 } },
  {
    day: DAY,
    harness: Harness.ClaudeCode,
    model,
    tokens: { input: 1_000_000, cache_read: 2_000_000 },
  },
  { day: DAY, harness: Harness.ClaudeCode, model: alias, tokens: { input: 500_000 } },
  { day: DAY, harness: Harness.ClaudeCode, model: unknownModel, tokens: { input: 7, output: 7 } },
  { day: DAY, harness: Harness.Cursor, model: unknownModel, tokens: { total: 900 } },
  { day: DAY, harness: Harness.Kiro, credits: 12.5 },
  { day: DAY_BEFORE, harness: Harness.ClaudeCode, model, tokens: { input: 2_000_000 } },
];

/** A stable name for this run's random model IDs, to key assertions by. */
function label(modelId: string | null): string {
  if (modelId === null) return 'none';
  return (
    new Map([
      [model, 'model'],
      [alias, 'alias'],
      [unknownModel, 'unknown'],
    ]).get(modelId) ?? modelId
  );
}

interface CostRow {
  harness: string;
  model_id: string | null;
  cost_usd: string | null;
  cost_coverage: string;
  cost_unpriced_reason: string | null;
  price_count: number;
}

describe.runIf(adminUrl && apiUrl)('rollup cost', () => {
  const owner = new pg.Pool({ connectionString: adminUrl });
  const worker = new pg.Pool({ connectionString: adminUrl, options: '-c role=fwcoach_rollup' });
  const api = new pg.Pool({ connectionString: apiUrl });

  // The fewest days back from 250 whose three days no Kiro credit rate covers.
  async function freeDaysAgo(): Promise<number> {
    const { rows } = await owner.query<{ n: number }>(
      `select n from generate_series(250, 3250) as n
       where not exists (
         select 1 from app.price_book p
         where p.kind = $1 and p.key = $2
           and p.effective_from <= $3::date - n + 1
           and (p.effective_to is null or p.effective_to > $3::date - n - 1))
       order by n limit 1`,
      [PriceKind.Credit, Harness.Kiro, daysAgo(0)],
    );
    const n = rows[0]?.n;
    if (n === undefined)
      throw new Error('No free day for the reprice test. Recreate the test database.');
    return n;
  }

  beforeAll(async () => {
    const n = await freeDaysAgo();
    DAY = daysAgo(n);
    DAY_BEFORE = daysAgo(n + 1);
    DAY_AFTER = daysAgo(n - 1);
    dated = { source, effectiveTo: DAY_AFTER };
    await owner.query('select app.ensure_event_partitions($1::date, 2)', [DAY_BEFORE]);
    const events = fixtures().map((f, index) => ({
      id: randomUUID(),
      occurred_at: `${f.day}T08:00:00.000Z`,
      harness: f.harness,
      payload: {
        model: { name: f.model ?? null },
        data: { generation: { id: `generation-${index}` }, tokens: f.tokens ?? {} },
        ext: { fwcoach: f.credits === undefined ? {} : { credits: { amount: f.credits } } },
      },
    }));
    await owner.query(
      `insert into app.event (msg_id, occurred_at, device_id, engineer_id, harness, event_type, session_id, payload)
       select id, occurred_at, $2, $3, harness, $4, 'session-1', payload
       from jsonb_to_recordset($1::jsonb) as f(id uuid, occurred_at timestamptz, harness text, payload jsonb)`,
      [JSON.stringify(events), device, engineer, EventType.TokenUsage],
    );
    await loadSeed(
      api,
      seed({
        tokenPrices: [{ model, input: '3', output: '15', ...dated, effectiveFrom: DAY_BEFORE }],
        aliases: [{ alias, priceKey: model, source }],
      }),
    );
  });

  afterAll(async () => {
    await owner.query('delete from app.event where device_id = $1', [device]);
    await worker.query('delete from app.request_rollup_daily where engineer_id = $1', [engineer]);
    await worker.query('delete from app.session_activity_daily where engineer_id = $1', [engineer]);
    await worker.query('delete from app.rollup_day where day in ($1, $2)', [DAY, DAY_BEFORE]);
    await worker.query('delete from app.rollup_dirty_day where day in ($1, $2)', [DAY, DAY_BEFORE]);
    await Promise.all([owner.end(), worker.end(), api.end()]);
  });

  const costs = async (day: string) => {
    const { rows } = await worker.query<CostRow>(
      `select harness, model_id, cost_usd::text, cost_coverage::text, cost_unpriced_reason,
         cardinality(cost_price_ids) as price_count
       from app.request_rollup_daily where engineer_id = $1 and day = $2
       order by harness, model_id`,
      [engineer, day],
    );
    return new Map(rows.map((r) => [`${r.harness}/${label(r.model_id)}`, r]));
  };
  // Every column of every event this file wrote, as Postgres prints it.
  const rawEvents = async () => {
    const { rows } = await owner.query<{ digest: string; n: string }>(
      `select md5(string_agg(e::text, '|' order by msg_id)) as digest, count(*) as n
       from app.event e where device_id = $1`,
      [device],
    );
    return rows[0];
  };

  it('prices a rebuilt day: sourced rows get a cost, the rest get null and a reason', async () => {
    await rollupDay(worker, DAY);
    const rows = await costs(DAY);

    // 2,000,000 input at $3 and 100,000 output at $15 per million. The cache
    // reads have no price row, so they are left out and coverage drops.
    const priced = rows.get('claude-code/model');
    expect(priced).toMatchObject({
      cost_usd: '7.5',
      cost_unpriced_reason: UnpricedReason.NoPriceForModel,
      price_count: 2,
    });
    expect(Number(priced?.cost_coverage)).toBeCloseTo(2_100_000 / 4_100_000, 10);
    expect(rows.get('claude-code/alias')).toMatchObject({ cost_usd: '1.5', cost_coverage: '1' });
    expect(rows.get('claude-code/unknown')).toMatchObject({
      cost_usd: null,
      cost_coverage: '0',
      cost_unpriced_reason: UnpricedReason.NoPriceForModel,
      price_count: 0,
    });
    expect(rows.get('cursor/unknown')).toMatchObject({
      cost_usd: null,
      cost_coverage: '0',
      cost_unpriced_reason: UnpricedReason.UsageNotMeasured,
    });
    expect(rows.get('kiro/none')).toMatchObject({
      cost_usd: null,
      cost_coverage: '0',
      cost_unpriced_reason: UnpricedReason.NoCreditRate,
    });
  });

  it('gives the same cost when the day is rebuilt again', async () => {
    const before = await costs(DAY);
    await rollupDay(worker, DAY);
    expect(await costs(DAY)).toEqual(before);
  });

  it('recomputes cost after a price change and leaves raw events byte-identical', async () => {
    await rollupDay(worker, DAY_BEFORE);
    const eventsBefore = await rawEvents();
    expect(eventsBefore?.n).toBe(String(fixtures().length));

    // A new input price from DAY on. DAY_BEFORE stays on the old row.
    await loadSeed(
      api,
      seed({ tokenPrices: [{ model, input: '6', ...dated, effectiveFrom: DAY }] }),
    );
    await rollupDay(worker, DAY);
    await rollupDay(worker, DAY_BEFORE);

    expect((await costs(DAY)).get('claude-code/model')?.cost_usd).toBe('13.5');
    expect((await costs(DAY)).get('claude-code/alias')?.cost_usd).toBe('3');
    expect((await costs(DAY_BEFORE)).get('claude-code/model')?.cost_usd).toBe('6');
    expect(await rawEvents()).toEqual(eventsBefore);
  });

  it('prices credits on the next run once a sourced rate exists, and still shows credits', async () => {
    // The seed has no Kiro rate, and other tests must keep seeing none, so
    // the rate ends before any day another file prices.
    await loadSeed(
      api,
      seed({
        creditRates: [
          {
            provider: Harness.Kiro,
            usdPerCredit: '0.04',
            source,
            effectiveFrom: DAY,
            effectiveTo: DAY_AFTER,
          },
        ],
      }),
    );
    await rollupDay(worker, DAY);
    const { rows } = await worker.query<{
      credits: string;
      cost_usd: string;
      cost_coverage: string;
    }>(
      `select credits::text, cost_usd::text, cost_coverage::text from app.request_rollup_daily
       where engineer_id = $1 and day = $2 and harness = $3`,
      [engineer, DAY, Harness.Kiro],
    );
    expect(rows).toEqual([{ credits: '12.5', cost_usd: '0.5', cost_coverage: '1' }]);
  });

  // Runs in a transaction that is rolled back: the dirty queue is shared with
  // other test files, and a committed marker could be consumed before the
  // assertion reads it.
  async function dirtyDaysAfter(statement: string, values: unknown[]): Promise<string[]> {
    const client = await owner.connect();
    try {
      await client.query('begin');
      await client.query('delete from app.rollup_dirty_day where day in ($1, $2)', [
        DAY,
        DAY_BEFORE,
      ]);
      await client.query(statement, values);
      const { rows } = await client.query<{ day: string }>(
        'select day::text from app.rollup_dirty_day where day in ($1, $2) order by day',
        [DAY, DAY_BEFORE],
      );
      return rows.map((r) => r.day);
    } finally {
      await client.query('rollback');
      client.release();
    }
  }

  it('queues the rolled-up days a new price covers, and no other day', async () => {
    const queued = await dirtyDaysAfter(
      `insert into app.price_book
         (kind, key, token_class, unit_price_usd, unit, source, effective_from, effective_to)
       values ('token', $1, 'input', 9, 'per_1m_tokens', $2, $3, $4)`,
      [model, source, DAY, DAY_AFTER],
    );
    expect(queued).toEqual([DAY]);
  });

  it('queues every rolled-up day when an alias is added', async () => {
    const queued = await dirtyDaysAfter(
      'insert into app.model_alias (alias, price_key, source) values ($1, $2, $3)',
      [`alias-${randomUUID()}`, model, source],
    );
    expect(queued).toEqual([DAY_BEFORE, DAY]);
  });

  it('clears the queued day when the rollup job rebuilds it', async () => {
    await loadSeed(
      api,
      seed({ tokenPrices: [{ model, output: '30', ...dated, effectiveFrom: DAY }] }),
    );
    await rollupDay(worker, DAY);
    const { rows } = await worker.query('select 1 from app.rollup_dirty_day where day = $1', [DAY]);
    expect(rows).toEqual([]);
    expect((await costs(DAY)).get('claude-code/model')?.cost_usd).toBe('15');
  });

  it('lets the rollup worker change cost columns only', async () => {
    await expect(
      worker.query('update app.request_rollup_daily set requests = 0 where engineer_id = $1', [
        engineer,
      ]),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
