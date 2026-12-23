import { randomUUID } from 'node:crypto';

import { api, EventType, Harness } from '@fwcoach/contracts';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { rollupDay } from '../jobs/rollup-daily.js';
import {
  costTotal,
  mergeCostLines,
  readCostLines,
  readUnpricedRequests,
  type CostFacts,
} from './cost-totals.js';
import { add, formatDecimal, parseDecimal, ZERO } from './decimal.js';
import { TokenClass, UnpricedReason } from './price-book.js';
import { loadSeed, type PriceSeed } from './seed.js';

const adminUrl = process.env['DATABASE_URL'];
const apiUrl = process.env['APP_DATABASE_URL'];

// Rebuilding a day replaces every row of that day, so this file keeps to a
// day no other integration test rolls up.
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const DAY = daysAgo(240);
const DAY_AFTER = daysAgo(239);

const engineer = `synthetic-be4-cost-${randomUUID()}`;
const device = `synthetic-be4-cost-device-${randomUUID()}`;
const model = `model-${randomUUID()}`;
const source = 'synthetic price list';
// Prices end at DAY_AFTER so they never queue a day another test file owns.
const dated = { source, effectiveTo: DAY_AFTER };

const seed = (over: Partial<PriceSeed>): PriceSeed => ({
  retrievedOn: '2026-12-14',
  assumptions: [],
  tokenPrices: [],
  creditRates: [],
  gpuRates: [],
  aliases: [],
  ...over,
});

// The report routes run the same `member` CTE over (day, engineer_id).
const member = 'select $1::text as engineer_id, $2::date as day';

describe.runIf(adminUrl && apiUrl)('cost totals and ?explain=true', () => {
  const owner = new pg.Pool({ connectionString: adminUrl });
  const worker = new pg.Pool({ connectionString: adminUrl, options: '-c role=fwcoach_rollup' });
  const apiPool = new pg.Pool({ connectionString: apiUrl });

  beforeAll(async () => {
    await owner.query('select app.ensure_event_partitions($1::date, 2)', [DAY]);
    const events = [
      { harness: Harness.ClaudeCode, tokens: { input: 1_000_000, output: 100_000 } },
      { harness: Harness.ClaudeCode, tokens: { input: 3, cache_read: 2_000_000 } },
      { harness: Harness.Cursor, tokens: { input: 500_000, output: 7 } },
      { harness: Harness.Kiro, tokens: {}, credits: 12.5 },
    ].map((f, index) => ({
      id: randomUUID(),
      occurred_at: `${DAY}T08:00:00.000Z`,
      harness: f.harness,
      payload: {
        model: { name: f.credits === undefined ? model : null },
        data: { generation: { id: `generation-${index}` }, tokens: f.tokens },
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
      apiPool,
      seed({
        tokenPrices: [{ model, input: '3', output: '15', ...dated, effectiveFrom: DAY }],
      }),
    );
  });

  afterAll(async () => {
    await owner.query('delete from app.event where device_id = $1', [device]);
    await worker.query('delete from app.request_rollup_daily where engineer_id = $1', [engineer]);
    await worker.query('delete from app.session_activity_daily where engineer_id = $1', [engineer]);
    await worker.query('delete from app.rollup_day where day = $1', [DAY]);
    await worker.query('delete from app.rollup_dirty_day where day = $1', [DAY]);
    await Promise.all([owner.end(), worker.end(), apiPool.end()]);
  });

  // What usage-reports.ts reads per group, here one group per harness.
  async function totals() {
    const client = await worker.connect();
    try {
      const facts = await client.query<{
        harness: string;
        cost_usd: string | null;
        requests: number;
        priced_requests: number;
      }>(
        `select harness, sum(cost_usd)::text as cost_usd, sum(requests)::float8 as requests,
           sum(requests * coalesce(cost_coverage, 0))::float8 as priced_requests
         from app.request_rollup_daily where engineer_id = $1 and day = $2
         group by harness order by harness`,
        [engineer, DAY],
      );
      const lines = await readCostLines(client, member, [engineer, DAY]);
      const unpriced = await readUnpricedRequests(client, member, [engineer, DAY]);
      const byHarness = new Map(
        facts.rows.map((row) => {
          const fact: CostFacts = {
            costUsd: row.cost_usd,
            requests: row.requests,
            pricedRequests: row.priced_requests,
          };
          const explain = mergeCostLines(lines.filter((line) => line.harness === row.harness));
          const reasons = unpriced.filter((slice) => slice.harness === row.harness);
          return [row.harness, { fact, cost: costTotal([fact], reasons, explain) }];
        }),
      );
      const all = [...byHarness.values()];
      const total = costTotal(
        all.map((entry) => entry.fact),
        unpriced,
        mergeCostLines(lines),
      );
      return { byHarness, total, exact: all.map((entry) => entry.fact.costUsd) };
    } finally {
      client.release();
    }
  }

  const byClass = (lines: api.CostLine[] | undefined) =>
    (lines ?? []).map((line) => [line.price.tokenClass, line.quantity]).sort();
  const sumLines = (lines: api.CostLine[] | undefined) =>
    formatDecimal((lines ?? []).reduce((sum, line) => add(sum, parseDecimal(line.costUsd)), ZERO));
  const sumExact = (costs: (string | null)[]) =>
    formatDecimal(
      costs.reduce((sum, cost) => (cost === null ? sum : add(sum, parseDecimal(cost))), ZERO),
    );

  it('explains every total with lines that add up to it exactly', async () => {
    await rollupDay(worker, DAY);
    const { byHarness, total, exact } = await totals();

    for (const { cost } of byHarness.values()) expect(api.Cost.parse(cost)).toEqual(cost);
    expect(api.Cost.parse(total)).toEqual(total);

    // 1,000,003 input at $3 and 100,000 output at $15 per million for Claude
    // Code. Cache reads have no price, so they lower coverage, not cost.
    const claude = byHarness.get(Harness.ClaudeCode)?.cost;
    expect(sumLines(claude?.explain)).toBe('4.500009');
    expect(claude?.costUsd).toBe(4.500009);
    expect(byClass(claude?.explain)).toEqual([
      [TokenClass.Input, '1000003'],
      [TokenClass.Output, '100000'],
    ]);

    // Kiro has credits and no credit rate: no cost, no lines, coverage 0.
    expect(byHarness.get(Harness.Kiro)?.cost).toEqual({
      costUsd: null,
      costCoverage: 0,
      unpricedReason: UnpricedReason.NoCreditRate,
      explain: [],
    });

    // The same input price row is used by two harnesses: merged in the total.
    expect(byClass(total.explain)).toEqual([
      [TokenClass.Input, '1500003'],
      [TokenClass.Output, '100007'],
    ]);
    expect(total.costUsd).toBe(6.000114);
    expect(sumLines(total.explain)).toBe(sumExact(exact));
    expect(total.costUsd).toBe(Number(sumExact(exact)));
    expect(total.costCoverage).toBeGreaterThan(0);
    expect(total.costCoverage).toBeLessThan(1);
  });

  it('explains the new price after a price change is applied', async () => {
    const before = await totals();
    await loadSeed(
      apiPool,
      seed({ tokenPrices: [{ model, input: '6', ...dated, effectiveFrom: DAY }] }),
    );
    await rollupDay(worker, DAY);
    const after = await totals();

    const inputBefore = before.total.explain?.find(
      (line) => line.price.tokenClass === TokenClass.Input,
    );
    const inputAfter = after.total.explain?.find(
      (line) => line.price.tokenClass === TokenClass.Input,
    );
    expect(inputAfter?.price.unitPriceUsd).toBe('6');
    expect(inputAfter?.price.id).not.toBe(inputBefore?.price.id);
    expect(sumLines(after.total.explain)).toBe(sumExact(after.exact));
    // 1,500,003 input at $6 plus 100,007 output at $15 per million.
    expect(after.total.costUsd).toBe(10.500123);
  });
});
