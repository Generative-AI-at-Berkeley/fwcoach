import { randomUUID } from 'node:crypto';

import { EventType, Harness } from '@fwcoach/contracts';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

import { rollupDay, rollupDirtyDays } from './rollup-daily.js';

const adminUrl = process.env['DATABASE_URL'];
const apiUrl = process.env['APP_DATABASE_URL'];
const engineer = 'synthetic-be3-engineer';
const device = 'synthetic-be3-device';
const first = new Date(Date.now() - 230 * 86_400_000);

function dayAt(index: number): string {
  return new Date(first.getTime() + index * 86_400_000).toISOString().slice(0, 10);
}

type Usage = {
  model: string;
  harness: Harness;
  total?: number | undefined;
  output?: number | undefined;
};
type Event = Usage & {
  generation: string;
  session: string;
  child?: string;
  engineer?: string | undefined;
};
type Row = {
  harness: string;
  model_id: string;
  requests: string;
  requests_with_tokens: string;
  requests_with_total: string;
  tokens_output: string | null;
  tokens_total: string | null;
};

function foldDay(events: Event[]): Row[] {
  const generations = new Map<string, Event>();
  const groups = new Map<string, Usage[]>();
  for (const event of events) {
    if (!event.engineer) continue;
    const key = JSON.stringify([event.harness, event.session, event.child, event.generation]);
    const prior = generations.get(key);
    generations.set(key, {
      ...event,
      total: event.total ?? prior?.total,
      output: event.output ?? prior?.output,
    });
  }
  for (const event of generations.values()) {
    const group = JSON.stringify([event.harness, event.model]);
    const rows = groups.get(group) ?? [];
    rows.push(event);
    groups.set(group, rows);
  }
  function total(values: Usage[], field: 'total' | 'output'): string | null {
    const known = values.flatMap((value) => value[field] ?? []);
    return known.length ? String(known.reduce((a, b) => a + b, 0)) : null;
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, values]) => ({
      harness: values[0]!.harness,
      model_id: values[0]!.model,
      requests: String(values.length),
      requests_with_tokens: String(
        values.filter((x) => x.total !== undefined || x.output !== undefined).length,
      ),
      requests_with_total: String(values.filter((x) => x.total !== undefined).length),
      tokens_output: total(values, 'output'),
      tokens_total: total(values, 'total'),
    }));
}

function sample(index: number): Event[] {
  const cursor = {
    model: 'synthetic-cursor',
    harness: Harness.Cursor,
    session: 's1',
    engineer,
    generation: `measured-${index}`,
    total: index % 3 === 0 ? 0 : index,
  };
  const claude = {
    model: 'synthetic-claude-a',
    harness: Harness.ClaudeCode,
    session: 's1',
    engineer,
    generation: `class-only-${index}`,
    output: index * 2,
  };
  return [
    cursor,
    cursor,
    { ...cursor, output: index + 1, total: undefined },
    {
      model: cursor.model,
      harness: cursor.harness,
      session: 's1',
      engineer,
      generation: `missing-${index}`,
    },
    { ...cursor, engineer: undefined, total: 10_000 },
    claude,
    { ...claude, model: 'synthetic-claude-b', session: 's2' },
    { ...claude, child: 'child-1' },
  ];
}

describe.runIf(adminUrl && apiUrl)('rollupDay on app.event', () => {
  const owner = new pg.Pool({ connectionString: adminUrl });
  const worker = new pg.Pool({ connectionString: adminUrl, options: '-c role=fwcoach_rollup' });
  const api = new pg.Pool({ connectionString: apiUrl });
  // Late events arrive the way ingestion stores them, under its role.
  const ingest = new pg.Pool({ connectionString: adminUrl, options: '-c role=fwcoach_ingest' });
  afterAll(async () => {
    await Promise.all([owner.end(), worker.end(), api.end(), ingest.end()]);
  });

  it('rejects the current UTC day', async () => {
    const today = new Date().toISOString().slice(0, 10);
    await expect(rollupDay(worker, today)).rejects.toThrow('completed UTC day');
  });

  it('expires old inventory details while carrying the surviving install forward', async () => {
    const recent = new Date(Date.now() - 4 * 86_400_000).toISOString().slice(0, 10);
    const synthetic = 'synthetic-inventory-retention';
    const install = (id: string, scope: string) => ({ id, name: id, scope });
    const snapshot = `insert into app.skill_inventory_snapshot (
      day, engineer_id, device_id, harness, observed_at, msg_id, skills, complete_scopes
    ) values ($1, $2, $2, $3, $4, $5, $6, $7)`;
    try {
      await worker.query(snapshot, [
        '2020-01-01',
        synthetic,
        Harness.ClaudeCode,
        '2020-01-01T00:00:00Z',
        randomUUID(),
        JSON.stringify([install('removed', 'user'), install('kept', 'workspace')]),
        JSON.stringify(['user', 'workspace']),
      ]);
      await worker.query(snapshot, [
        '2020-01-02',
        synthetic,
        Harness.ClaudeCode,
        '2020-01-02T00:00:00Z',
        randomUUID(),
        '[]',
        JSON.stringify(['user']),
      ]);
      await rollupDay(worker, recent);
      const detail = await worker.query(
        'select 1 from app.skill_inventory_snapshot where engineer_id = $1',
        [synthetic],
      );
      expect(detail.rows).toEqual([]);
      const current = await worker.query(
        'select skill_id from app.skill_install_daily where engineer_id = $1 and day = $2',
        [synthetic, recent],
      );
      expect(current.rows).toEqual([{ skill_id: 'kept' }]);
      const baseline = await worker.query(
        'select skills from app.skill_inventory_baseline where engineer_id = $1',
        [synthetic],
      );
      expect(baseline.rows).toEqual([{ skills: [{ id: 'kept', scope: 'workspace' }] }]);
      const first = await worker.query(
        'select day::text as day from app.skill_first_observed where engineer_id = $1 and skill_id = $2',
        [synthetic, 'kept'],
      );
      expect(first.rows).toEqual([{ day: '2020-01-01' }]);
      await expect(api.query('select * from app.skill_inventory_baseline')).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await worker.query('delete from app.skill_inventory_snapshot where engineer_id = $1', [
        synthetic,
      ]);
      await worker.query('delete from app.skill_inventory_baseline where engineer_id = $1', [
        synthetic,
      ]);
      await worker.query('delete from app.skill_first_observed where engineer_id = $1', [
        synthetic,
      ]);
      await worker.query('delete from app.skill_install_daily where engineer_id = $1', [synthetic]);
      await worker.query('delete from app.rollup_day where day = $1', [recent]);
    }
  });

  it('rebuilds a three-day-late event and keeps child usage in the parent session', async () => {
    const day = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
    const id = 'synthetic-be3-late';
    const occurred = `${day}T01:00:00Z`;
    const insert = `insert into app.event (
      msg_id, occurred_at, device_id, engineer_id, harness, event_type, session_id, payload
    ) values ($1, $2, $3, $3, $4, $5, 'synthetic-parent', $6)`;
    async function event(type: EventType, payload: object) {
      await ingest.query(insert, [randomUUID(), occurred, id, Harness.ClaudeCode, type, payload]);
    }
    try {
      await owner.query('select app.ensure_event_partitions($1::date)', [day]);
      await event(EventType.SessionStart, {});
      await event(EventType.TokenUsage, {
        data: { generation: { id: 'p' }, tokens: { total: 100 } },
      });
      await rollupDay(worker, day);
      await event(EventType.TokenUsage, {
        data: { generation: { id: 'c' }, tokens: { total: 30 } },
        ext: { fwcoach: { subagent_id: 'synthetic-child', is_subagent: true } },
      });
      await rollupDirtyDays(worker);
      const usage = await worker.query(
        'select tokens_total, tokens_subagent from app.request_rollup_daily where day = $1 and engineer_id = $2',
        [day, id],
      );
      expect(usage.rows).toEqual([{ tokens_total: '130', tokens_subagent: '30' }]);
      const sessions = await worker.query(
        'select session_id, is_orphan from app.session_fact where engineer_id = $1',
        [id],
      );
      expect(sessions.rows).toEqual([{ session_id: 'synthetic-parent', is_orphan: false }]);
    } finally {
      await owner.query('delete from app.event where device_id = $1', [id]);
      await worker.query('delete from app.request_rollup_daily where engineer_id = $1', [id]);
      await worker.query('delete from app.session_activity_daily where engineer_id = $1', [id]);
      await worker.query('delete from app.rollup_day where day = $1', [day]);
      await worker.query('delete from app.rollup_dirty_day where day = $1', [day]);
    }
    // The dirty queue is shared, so this also rebuilds days other files queued.
  }, 60_000);

  it('matches a reference fold for 200 UTC days and replaces a day idempotently', async () => {
    const days = Array.from({ length: 200 }, (_, index) => sample(index));
    const fixtures = days.flatMap((events, index) =>
      events.map((event) => ({
        id: randomUUID(),
        occurred_at: `${dayAt(index)}T00:00:00.000Z`,
        engineer_id: event.engineer ?? null,
        harness: event.harness,
        session_id: event.session,
        payload: {
          model: { name: event.model, resolved: null },
          data: {
            generation: { id: event.generation },
            tokens: { total: event.total, output: event.output },
          },
          ext: { fwcoach: { subagent_id: event.child } },
        },
      })),
    );
    await owner.query('select app.ensure_event_partitions($1::date, 8)', [dayAt(0)]);
    try {
      await owner.query(
        `insert into app.event (msg_id, occurred_at, device_id, engineer_id, harness, event_type, session_id, payload)
         select id, occurred_at, $2, engineer_id, harness, $3, session_id, payload
         from jsonb_to_recordset($1::jsonb) as fixture(
           id uuid, occurred_at timestamptz, engineer_id text, harness text, session_id text, payload jsonb
         )`,
        [JSON.stringify(fixtures), device, EventType.TokenUsage],
      );
      async function read(day: string) {
        const { rows } = await worker.query<Row>(
          `select harness, model_id, requests, requests_with_tokens, requests_with_total,
             tokens_output, tokens_total
           from app.request_rollup_daily where engineer_id = $1 and day = $2 order by harness, model_id`,
          [engineer, day],
        );
        return rows;
      }
      for (const [index, events] of days.entries()) {
        const day = dayAt(index);
        await rollupDay(worker, day);
        expect(await read(day), day).toEqual(foldDay(events));
      }
      const before = await read(dayAt(0));
      await rollupDay(worker, dayAt(0));
      expect(await read(dayAt(0))).toEqual(before);
      // The API role reads rollups only under app.protect(): with no caller
      // set, it sees nothing.
      expect((await api.query('select * from app.request_rollup_daily')).rows).toEqual([]);
    } finally {
      await owner.query('delete from app.event where device_id = $1', [device]);
      await worker.query('delete from app.request_rollup_daily where engineer_id = $1', [engineer]);
      await worker.query('delete from app.session_activity_daily where engineer_id = $1', [
        engineer,
      ]);
      await worker.query('delete from app.rollup_day where day >= $1 and day <= $2', [
        dayAt(0),
        dayAt(199),
      ]);
    }
    // 200 rebuilds, each one transaction. Other integration files share the database.
  }, 120_000);
});
