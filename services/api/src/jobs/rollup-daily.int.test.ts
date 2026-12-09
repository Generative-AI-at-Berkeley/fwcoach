import { createRequire } from 'node:module';

import { EventType, Harness, TelemetryEvent, eventId } from '@fwcoach/contracts';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

const url = process.env['APP_DATABASE_URL'];
const require = createRequire(import.meta.url);
const template = TelemetryEvent.parse(require('@fwcoach/contracts/fixtures/v2/token_usage.json'));
if (template.event_type !== EventType.TokenUsage) throw new Error('Expected a token usage fixture');

type TokenEvent = typeof template;
type Tokens = TokenEvent['data']['tokens'];
type FixtureEvent = { engineer: string | null; event: TokenEvent };
type RollupRow = {
  engineer: string;
  harness: string;
  model: string;
  requests: number;
  requestsWithTokens: number;
  requestsWithTotal: number;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  total: number | null;
};

const engineer = 'synthetic-be3-engineer';
const model = 'synthetic-model';
const status = { Completed: 'completed', NoData: 'no-data' } as const;

// This read-only slice can run before BE-2 supplies protection for persisted facts.
const dailyUsage = `
  with generations as (
    select distinct on (engineer_id, harness, session_id, child, generation)
      engineer_id as engineer, harness, model, tokens
    from (
      select engineer_id, coalesce(payload #>> '{ext,fwcoach,harness}', harness) as harness,
        session_id, payload #>> '{ext,fwcoach,subagent_id}' as child,
        payload #>> '{data,generation,id}' as generation,
        payload #>> '{model,resolved}' as model, payload #> '{data,tokens}' as tokens,
        occurred_at, msg_id
      from app.event
      where occurred_at >= $1::timestamptz and occurred_at < $2::timestamptz
        and event_type = $3 and device_id = $4
    ) as scoped
    where engineer_id is not null
    order by engineer_id, harness, session_id, child, generation, occurred_at, msg_id
  )
  select engineer, harness, model, count(*)::int as requests,
    (count(*) filter (where tokens ?| array['input','output','cache_read','cache_write','total']))::int
      as "requestsWithTokens",
    count(tokens->>'total')::int as "requestsWithTotal",
    sum((tokens->>'input')::numeric)::text as input,
    sum((tokens->>'output')::numeric)::text as output,
    sum((tokens->>'cache_read')::numeric)::text as "cacheRead",
    sum((tokens->>'cache_write')::numeric)::text as "cacheWrite",
    sum((tokens->>'total')::numeric)::text as total
  from generations
  group by engineer, harness, model
  order by engineer, harness, model`;

function utcStart(offset: number): string {
  return new Date(Date.UTC(2031, 0, 1 + offset)).toISOString();
}

function usage(
  offset: number,
  generation: string,
  tokens: Tokens,
  harness: Harness = Harness.Cursor,
  copy = 0,
): FixtureEvent {
  const occurredAt = utcStart(offset);
  const id = eventId('be-3-fixture', offset, generation, copy);
  const event = TelemetryEvent.parse({
    ...template,
    event_id: id,
    occurred_at: occurredAt,
    sent_at: occurredAt,
    source: { ...template.source, ide: harness },
    model: { ...template.model, resolved: model },
    data: {
      generation: {
        id: generation,
        loop_count: 1,
        status: Object.keys(tokens).length ? status.Completed : status.NoData,
      },
      tokens,
    },
  });
  if (event.event_type !== EventType.TokenUsage) throw new Error('Expected token usage');
  return { engineer, event };
}

function sumKnown(values: (number | undefined)[]): number | null {
  const measured = values.filter((value) => value !== undefined);
  return measured.length ? measured.reduce((sum, value) => sum + value, 0) : null;
}

function foldDay(events: FixtureEvent[]): RollupRow[] {
  const rows: RollupRow[] = [];
  for (const harness of [Harness.ClaudeCode, Harness.Cursor]) {
    const generations = new Map<string, Tokens>();
    for (const { event, engineer: attributed } of events) {
      if (!attributed || event.source.ide !== harness) continue;
      const key = event.data.generation.id;
      if (!generations.has(key)) generations.set(key, event.data.tokens);
    }
    const tokens = [...generations.values()];
    if (!tokens.length) continue;
    rows.push({
      engineer,
      harness,
      model,
      requests: tokens.length,
      requestsWithTokens: tokens.filter((measurement) => Object.keys(measurement).length > 0)
        .length,
      requestsWithTotal: tokens.filter((measurement) => measurement.total !== undefined).length,
      input: sumKnown(tokens.map((measurement) => measurement.input)),
      output: sumKnown(tokens.map((measurement) => measurement.output)),
      cacheRead: sumKnown(tokens.map((measurement) => measurement.cache_read)),
      cacheWrite: sumKnown(tokens.map((measurement) => measurement.cache_write)),
      total: sumKnown(tokens.map((measurement) => measurement.total)),
    });
  }
  return rows;
}

type Counts = 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'total';
type SqlRow = Omit<RollupRow, Counts> & Record<Counts, string | null>;

function readCounts(row: SqlRow): RollupRow {
  return {
    ...row,
    input: row.input === null ? null : Number(row.input),
    output: row.output === null ? null : Number(row.output),
    cacheRead: row.cacheRead === null ? null : Number(row.cacheRead),
    cacheWrite: row.cacheWrite === null ? null : Number(row.cacheWrite),
    total: row.total === null ? null : Number(row.total),
  };
}

describe.runIf(url)('daily token rollup on app.event', () => {
  const pool = new pg.Pool({ connectionString: url });
  afterAll(() => pool.end());

  it('matches an independent fold over 200 days and preserves missing totals', async () => {
    const days = Array.from({ length: 200 }, (_, day) => {
      const measured = day % 3 === 0 ? { total: 0 } : { input: day, total: day };
      return [
        usage(day, 'measured', measured),
        usage(day, 'measured', measured, Harness.Cursor, 1),
        usage(day, 'missing', {}),
        usage(
          day,
          'class-only',
          { output: day * 2, cache_read: day * 3, cache_write: day * 4 },
          Harness.ClaudeCode,
        ),
        { ...usage(day, 'unattributed', { total: 10_000 }), engineer: null },
      ];
    });
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query("set local time zone 'America/Los_Angeles'");
      await client.query('select app.ensure_event_partitions($1::date, 7)', ['2031-01-01']);
      const fixtures = days.flat().map(({ engineer: attributed, event }) => ({
        id: event.event_id,
        occurred_at: event.occurred_at,
        device: event.device.device_id,
        engineer: attributed,
        harness: event.source.ide,
        type: event.event_type,
        session_id: event.session.session_id,
        payload: event,
      }));
      await client.query(
        `insert into app.event
          (msg_id, occurred_at, device_id, engineer_id, harness, event_type, session_id, payload)
        select id, occurred_at, device, engineer, harness, type, session_id, payload
        from jsonb_to_recordset($1::jsonb) as
          fixture(id uuid, occurred_at timestamptz, device text, engineer text, harness text,
            type text, session_id text, payload jsonb)`,
        [JSON.stringify(fixtures)],
      );

      const actual: RollupRow[][] = [];
      for (let day = 0; day < days.length; day++) {
        const { rows } = await client.query<SqlRow>(dailyUsage, [
          utcStart(day),
          utcStart(day + 1),
          EventType.TokenUsage,
          template.device.device_id,
        ]);
        actual.push(rows.map(readCounts));
      }
      expect(actual).toEqual(days.map(foldDay));
      expect(actual[0]).toMatchObject([
        { requests: 1, requestsWithTokens: 1, requestsWithTotal: 0, total: null, output: 0 },
        { requests: 2, requestsWithTokens: 1, requestsWithTotal: 1, total: 0 },
      ]);
    } finally {
      await client.query('rollback');
      client.release();
    }
  });
});
