import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

import {
  ClaudeCodeAdapter,
  CursorAdapter,
  CursorAgentAdapter,
  InventoryAdapter,
  KiroAdapter,
  collectOnce,
  CollectorConfig,
  ContentLevel,
  createLogger,
  defaultScanners,
  formatMessages,
  loadKnownCatalog,
  MemoryBuffer,
  normalize,
  skillsCommand,
} from '@fwcoach/collector';
import {
  api,
  CollectorRejectReason,
  DEVICE_REGISTER_PATH,
  DeviceRegistration,
  decodeBatch,
  encodeBatch,
  EventType,
  Harness,
  NamePlaceholder,
  OTLP_LOGS_PATH,
  REQUEST_ID_HEADER,
  TelemetryEvent,
  type OtlpLogsRequest,
} from '@fwcoach/contracts';
import {
  generateDay,
  seedOrg,
  unseedOrg,
  type DayTraffic,
  type OrgRows,
  type SyntheticPerson,
} from '@fwcoach/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadConfig } from './config.js';
import {
  closeDb,
  DAY,
  INJECTED,
  query,
  replayContaminated,
  replayDay,
  replayOversized,
  replayShown,
  SEED,
  syntheticOrg,
  waitForStack,
  type ContaminatedUpload,
  type DeviceUpload,
  type OversizedUpload,
  type ShownUpload,
} from './runner.js';

const require = createRequire(import.meta.url);
const fixture = (name: string) =>
  TelemetryEvent.parse(
    JSON.parse(
      readFileSync(require.resolve(`@fwcoach/contracts/fixtures/v2/${name}.json`), 'utf8'),
    ),
  );
const tokenUsage = fixture('token_usage');
const run = promisify(execFile);
const { databaseUrl, ingestUrl, apiUrl } = loadConfig();
const rollupDate = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);

// Uploads need a credential from the device flow (BE-1), as a collector's do.
async function registerDevice(): Promise<string> {
  const response = await fetch(`${ingestUrl}${DEVICE_REGISTER_PATH}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer e2e-pipeline-registration-${randomUUID()}`,
      'content-type': 'application/json',
    },
    body: '{}',
  });
  expect(response.status).toBe(200);
  return DeviceRegistration.parse(await response.json()).credential;
}

async function uploadAndRollUp(pool: pg.Pool, totals: number[]) {
  const engineer = `synthetic-be3-${randomUUID()}`;
  const session = `synthetic-session-${randomUUID()}`;
  const events = totals.map((total, i) =>
    TelemetryEvent.parse({
      ...tokenUsage,
      event_id: randomUUID(),
      occurred_at: `${rollupDate}T01:00:00Z`,
      sent_at: new Date().toISOString(),
      source: { ...tokenUsage.source, ide: Harness.ClaudeCode },
      session: { ...tokenUsage.session, session_id: session },
      data: {
        generation: { id: `generation-${i}`, status: 'completed', loop_count: 1 },
        tokens: { total },
      },
      ext: i === 0 ? {} : { fwcoach: { is_subagent: true, subagent_id: 'synthetic-child' } },
    }),
  );
  const batch = encodeBatch(events, { agentVersion: '0.1.0' });
  const ids = decodeBatch(batch).flatMap((result) => (result.ok ? [result.message.msg_id] : []));
  const worker = new URL(databaseUrl);
  worker.searchParams.set('options', '-c role=fwcoach_rollup');
  const facts = new pg.Pool({ connectionString: worker.toString() });
  try {
    const credential = await registerDevice();
    const response = await fetch(`${ingestUrl}${OTLP_LOGS_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify(batch),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    // BE-1 owns verified engineer attribution. This fixture associates only
    // the synthetic IDs it submitted until that integration is available.
    const stored = await pool.query(
      'update app.event set engineer_id = $1 where msg_id = any($2::uuid[])',
      [engineer, ids],
    );
    expect(stored.rowCount).toBe(events.length);
    await run('pnpm', ['--filter', '@fwcoach/api', 'job', 'rollup', '--day', rollupDate], {
      env: { ...process.env, ROLLUP_DATABASE_URL: worker.toString() },
      timeout: 60_000,
    });
    const result = await facts.query<{ total: string; child: string | null }>(
      'select tokens_total as total, tokens_subagent as child from app.request_rollup_daily where engineer_id = $1',
      [engineer],
    );
    const sessions = await facts.query<{ session_id: string }>(
      'select session_id from app.session_fact where engineer_id = $1',
      [engineer],
    );
    return { result: result.rows, sessions: sessions.rows, session };
  } finally {
    try {
      await pool.query('delete from app.event where msg_id = any($1::uuid[])', [ids]);
      await pool.query('delete from app.ingest_msg where msg_id = any($1::uuid[])', [ids]);
      await facts.query('delete from app.request_rollup_daily where engineer_id = $1', [engineer]);
      await facts.query('delete from app.session_activity_daily where engineer_id = $1', [
        engineer,
      ]);
    } finally {
      await facts.end();
    }
  }
}

const nextDay = (day: string) => new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);

/**
 * AG-4: uploads inventory snapshots as a collector does, attributes them to a
 * synthetic engineer of their own, rolls up their day, runs `read`, then
 * removes the rows. Each run uses a fresh device, so ingest never drops a
 * rerun's snapshot as a repeat.
 */
async function withInventoryRolledUp<T>(
  events: TelemetryEvent[],
  read: () => Promise<T>,
): Promise<T> {
  const engineer = `synthetic-ag4-${randomUUID()}`;
  const device = `dev_E2E_AG4_${randomUUID().slice(0, 8)}`;
  const fresh = events.map((event) =>
    TelemetryEvent.parse({
      ...event,
      event_id: randomUUID(),
      device: { ...event.device, device_id: device },
      sent_at: new Date().toISOString(),
    }),
  );
  const batch = encodeBatch(fresh, { agentVersion: '0.1.0' });
  const ids = decodeBatch(batch).flatMap((result) => (result.ok ? [result.message.msg_id] : []));
  const worker = new URL(databaseUrl);
  worker.searchParams.set('options', '-c role=fwcoach_rollup');
  const facts = new pg.Pool({ connectionString: worker.toString() });
  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    const response = await (await registeredUpload())(batch);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    const stored = await pool.query(
      'update app.event set engineer_id = $1 where msg_id = any($2::uuid[])',
      [engineer, ids],
    );
    expect(stored.rowCount).toBe(fresh.length);
    await run('pnpm', ['--filter', '@fwcoach/api', 'job', 'rollup', '--day', rollupDate], {
      env: { ...process.env, ROLLUP_DATABASE_URL: worker.toString() },
      timeout: 60_000,
    });
    return await read();
  } finally {
    try {
      await pool.query('delete from app.event where msg_id = any($1::uuid[])', [ids]);
      await pool.query('delete from app.ingest_msg where msg_id = any($1::uuid[])', [ids]);
      await facts.query('delete from app.skill_install_daily where engineer_id = $1', [engineer]);
      await facts.query('delete from app.skill_inventory_snapshot where engineer_id = $1', [
        engineer,
      ]);
    } finally {
      await facts.end();
      await pool.end();
    }
  }
}

/** Fixed synthetic prices for the BE-4 e2e check, so reruns reuse the same price_book rows. */
const E2E_PRICE_KEY = 'synthetic-e2e-priced-model';
const E2E_PRICE_SOURCE = 'synthetic e2e price list';
const E2E_PRICE_FROM = '2026-01-01';

interface CostRow {
  cost_usd: string | null;
  cost_coverage: string;
  cost_unpriced_reason: string | null;
}

/**
 * BE-4: uploads one day of Claude Code token usage for a model of its own,
 * rolls the day up, then hands over a way to read the day's cost, the raw
 * event rows and to run the rollup job again. Cleans up its rows after.
 */
async function withModelDay(
  pool: pg.Pool,
  model: string,
  work: (day: {
    cost: () => Promise<CostRow[]>;
    rawEvents: () => Promise<Record<string, unknown>[]>;
    rollUp: (args: string[]) => Promise<void>;
  }) => Promise<void>,
) {
  const engineer = `synthetic-be4-${randomUUID()}`;
  const events = [1, 2].map((i) =>
    TelemetryEvent.parse({
      ...tokenUsage,
      event_id: randomUUID(),
      occurred_at: `${rollupDate}T0${String(i)}:00:00Z`,
      sent_at: new Date().toISOString(),
      source: { ...tokenUsage.source, ide: Harness.ClaudeCode },
      model: { id: model, name: model, resolved: model, session: null },
      data: {
        generation: { id: `generation-${String(i)}`, status: 'completed', loop_count: 1 },
        // A million of each per event, so a per-1M price reads directly.
        tokens: { input: 1_000_000, output: 1_000_000, total: 2_000_000 },
      },
    }),
  );
  const batch = encodeBatch(events, { agentVersion: '0.1.0' });
  const ids = decodeBatch(batch).flatMap((result) => (result.ok ? [result.message.msg_id] : []));
  const worker = new URL(databaseUrl);
  worker.searchParams.set('options', '-c role=fwcoach_rollup');
  const facts = new pg.Pool({ connectionString: worker.toString() });
  const rollUp = async (args: string[]) => {
    await run('pnpm', ['--filter', '@fwcoach/api', 'job', 'rollup', ...args], {
      env: { ...process.env, ROLLUP_DATABASE_URL: worker.toString() },
      timeout: 60_000,
    });
  };
  try {
    const response = await (await registeredUpload())(batch);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    const stored = await pool.query(
      'update app.event set engineer_id = $1 where msg_id = any($2::uuid[])',
      [engineer, ids],
    );
    expect(stored.rowCount).toBe(events.length);
    await rollUp(['--day', rollupDate]);
    await work({
      cost: async () =>
        (
          await facts.query<CostRow>(
            `select cost_usd::text, cost_coverage::text, cost_unpriced_reason
             from app.request_rollup_daily where engineer_id = $1`,
            [engineer],
          )
        ).rows,
      rawEvents: async () =>
        (
          await pool.query<Record<string, unknown>>(
            `select msg_id, occurred_at, received_at, device_id, engineer_id, batch_id, harness,
               event_type, session_id, payload::text
             from app.event where msg_id = any($1::uuid[]) order by msg_id`,
            [ids],
          )
        ).rows,
      rollUp,
    });
  } finally {
    try {
      await pool.query('delete from app.event where msg_id = any($1::uuid[])', [ids]);
      await pool.query('delete from app.ingest_msg where msg_id = any($1::uuid[])', [ids]);
      await facts.query('delete from app.request_rollup_daily where engineer_id = $1', [engineer]);
      await facts.query('delete from app.session_activity_daily where engineer_id = $1', [
        engineer,
      ]);
    } finally {
      await facts.end();
    }
  }
}

const CLAUDE_CODE_FIXTURES = join(
  import.meta.dirname,
  '..',
  'packages',
  'collector',
  'fixtures',
  'claude-code',
);
// Every case folder, like quality.test.ts, so a new case is uploaded too.
const claudeCodeCases = readdirSync(CLAUDE_CODE_FIXTURES, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name);

/** Runs the Claude Code adapter over one synthetic fixture, as the daemon would. */
async function claudeCodeEvents(caseName: string): Promise<TelemetryEvent[]> {
  const root = join(CLAUDE_CODE_FIXTURES, caseName, 'claude');
  const { observations } = await new ClaudeCodeAdapter({ root }).collect({
    since: undefined,
    signal: new AbortController().signal,
  });
  const ctx = {
    harness: Harness.ClaudeCode,
    harnessVersion: null,
    agentVersion: '0.1.0',
    deviceId: 'dev_E2E_AG2',
  };
  return observations.map((o) => normalize(o, ctx));
}

/**
 * The spec 7.7 acceptance run, automated. Assumes the compose stack is up:
 * `docker compose up -d --wait`. AG-1 owns the runner (./runner.ts) and the
 * synthetic day of traffic every block below starts from: `beforeAll` uploads
 * it once, through the collector's buffer and uploader, before any check runs.
 *
 * Each todo is one acceptance criterion, tagged with the ticket that owns it.
 * The owner turns it into a real test as part of their ticket. Do not delete one.
 */

async function storesInPostgres(): Promise<boolean> {
  const res = await fetch(`${ingestUrl}/readyz`).catch(() => null);
  if (!res?.ok) return false;
  return ((await res.json()) as { store?: string }).store === 'postgres';
}
const stored = await storesInPostgres();

const FIXTURES = ['sessionStart', 'postToolUse', 'token_usage', 'tool_failed', 'sessionEnd'];

// Fresh IDs, dated now: events no earlier run has sent.
function freshEvents(count: number): TelemetryEvent[] {
  const now = new Date().toISOString();
  return Array.from({ length: count }, (_, i) => ({
    ...fixture(FIXTURES[i % FIXTURES.length] ?? 'sessionStart'),
    event_id: randomUUID(),
    occurred_at: now,
  }));
}

// BE-1's blocks send hand-built batches, so they register a device of their
// own, as a collector does on first run.
async function registeredUpload(): Promise<(body: OtlpLogsRequest) => Promise<Response>> {
  const credential = await registerDevice();
  return (body) =>
    fetch(`${ingestUrl}${OTLP_LOGS_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
}

// AG-2's uploads, each from a device of its own, like BE-1's blocks.
async function upload(events: TelemetryEvent[]): Promise<Response> {
  return (await registeredUpload())(encodeBatch(events, { agentVersion: '0.1.0' }));
}

/** Keys whose string value would be prompt or response text, or a path. */
const CONTENT_KEYS = new Set([
  'prompt',
  'prompt_text',
  'response',
  'response_text',
  'text',
  'content',
  'message',
  'file_path',
  'filepath',
  'path',
  'cwd',
  'workspace_root',
  'notebook_path',
]);
// An absolute or home-relative POSIX path, or a Windows drive path.
const PATH_LIKE = /^(\/|~\/|[a-z]:\\)/i;

/** Where in `value` a string carries text or a path, as `$.a.b` paths. */
function contentIn(value: unknown, at = '$', key = ''): string[] {
  if (typeof value === 'string') {
    return CONTENT_KEYS.has(key.toLowerCase()) || PATH_LIKE.test(value) ? [at] : [];
  }
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, child]) =>
    contentIn(child, `${at}.${k}`, Array.isArray(value) ? key : k),
  );
}

let org: readonly SyntheticPerson[];
let traffic: DayTraffic;
let uploads: DeviceUpload[];
let contaminated: ContaminatedUpload;
let shownUpload: ShownUpload;
let oversizedUpload: OversizedUpload;

beforeAll(async () => {
  await waitForStack();
  org = syntheticOrg();
  traffic = generateDay(org, DAY, SEED);
  uploads = await replayDay(traffic);
  const [first] = traffic.devices;
  if (first === undefined)
    throw new Error('generateDay returned no devices. Check syntheticOrg().');
  contaminated = await replayContaminated(first);
  shownUpload = await replayShown(first);
  if (traffic.oversized === null)
    throw new Error('generateDay returned no oversized event. Check syntheticOrg().');
  oversizedUpload = await replayOversized(traffic.oversized);
}, 180_000);
afterAll(closeDb);

describe('end to end', () => {
  describe('collector and ingest', () => {
    it('AG-1: ten synthetic engineers in three departments upload a day of traffic', async () => {
      const engineers = [...new Set(org.map((p) => p.employeeId))].sort();
      const departmentOf = new Map(org.map((p) => [p.employeeId, p.departmentId]));
      const employeeOf = new Map(uploads.map((u) => [u.deviceId, u.employeeId]));
      const sent = traffic.devices.flatMap((d) => d.events.map((e) => e.event_id));

      const rows = await query<{ device_id: string; events: number }>(
        `select device_id, count(*)::int as events from app.event
         where msg_id = any($1::uuid[]) group by device_id`,
        [sent],
      );

      expect(engineers.length).toBeGreaterThanOrEqual(10);
      expect(uploads.map((u) => u.employeeId).sort()).toEqual(engineers);
      expect(new Set(uploads.flatMap((u) => u.outcomes.map((o) => o.kind)))).toEqual(
        new Set(['accepted']),
      );
      // Each device's events stored once, under the device ID ingest minted
      // when it registered. replayDay uploads in traffic.devices order. The two
      // retried events in the first device's day count once.
      expect(Object.fromEntries(rows.map((r) => [r.device_id, r.events]))).toEqual(
        Object.fromEntries(
          traffic.devices.map((d, i) => [
            uploads[i]?.deviceId,
            new Set(d.events.map((e) => e.event_id)).size,
          ]),
        ),
      );
      expect(
        new Set(rows.map((r) => departmentOf.get(employeeOf.get(r.device_id) ?? ''))).size,
      ).toBe(3);
    });

    it('AG-1: no event in Postgres carries prompt text or a file path', async () => {
      const rows = await query<{ msg_id: string; payload: unknown }>(
        'select msg_id, payload from app.event',
      );
      const replayed = traffic.devices.flatMap((d) => d.events);
      const stored = new Set(rows.map((r) => r.msg_id));

      // Events built from observations that carried prompt text, paths and
      // unlisted keys, so the scan below has something it could catch.
      expect(contaminated.uploaded.length).toBeGreaterThan(0);
      expect(new Set(contaminated.outcomes.map((o) => o.kind))).toEqual(new Set(['accepted']));
      expect(contaminated.uploaded.filter((id) => !stored.has(id))).toEqual([]);
      // msg is neither a content key nor path-like, so the scan below would miss
      // prompt text there. Look for each injected string verbatim instead.
      const fromContaminated = new Set(contaminated.uploaded);
      expect(
        rows
          .filter((r) => fromContaminated.has(r.msg_id))
          .flatMap((r) => INJECTED.filter((s) => JSON.stringify(r.payload).includes(s)))
          .map((s) => `${s} survived`),
      ).toEqual([]);
      expect(rows.length).toBeGreaterThanOrEqual(new Set(replayed.map((e) => e.event_id)).size);
      expect(rows.flatMap((r) => contentIn(r.payload).map((at) => `${r.msg_id} ${at}`))).toEqual(
        [],
      );
    });

    it('AG-1: fwcoach show and --dry-run print what ingest stored, field for field', async () => {
      const { dryRun, shown, uploaded, outcomes, deviceId } = shownUpload;
      const rows = await query<{
        msg_id: string;
        occurred_at: Date;
        device_id: string;
        harness: string;
        event_type: string;
        session_id: string | null;
        payload: unknown;
      }>(
        `select msg_id::text as msg_id, occurred_at, device_id, harness, event_type, session_id, payload
         from app.event where msg_id = any($1::uuid[])`,
        [shown.map((m) => m.msg_id)],
      );
      // ingest-mock stores the payload and columns taken from it. The envelope's
      // other fields are constants it does not keep.
      const expected = shown.map((m) => ({
        msg_id: m.msg_id,
        occurred_at: new Date(m.payload.occurred_at),
        device_id: deviceId,
        harness: m.payload.source.ide,
        event_type: m.payload.event_type,
        session_id: m.payload.session.session_id,
        payload: m.payload,
      }));
      const byId = (a: { msg_id: string }, b: { msg_id: string }) =>
        a.msg_id.localeCompare(b.msg_id);

      expect(new Set(outcomes.map((o) => o.kind))).toEqual(new Set(['accepted']));
      expect(shown.length).toBeGreaterThan(0);
      // show lists every event ingest accepted, and dry run predicted exactly those.
      expect(shown.map((m) => m.msg_id).sort()).toEqual([...uploaded].sort());
      expect(formatMessages(shown)).toBe(formatMessages(dryRun));
      expect(rows.sort(byId)).toStrictEqual(expected.sort(byId));
    });
    describe.runIf(stored)('BE-1, in Postgres', () => {
      const pool = new pg.Pool({ connectionString: databaseUrl });
      afterAll(() => pool.end());

      async function rowsPerMsg(ids: readonly string[]) {
        const { rows } = await pool.query<{ msgs: string; events: string; worst: string }>(
          `select (select count(*) from app.ingest_msg where msg_id = any($1))::text as msgs,
                  (select count(*) from app.event where msg_id = any($1))::text as events,
                  (select coalesce(max(n), 0) from (select count(*) as n from app.event
                     where msg_id = any($1) group by msg_id) per)::text as worst`,
          [ids],
        );
        return rows[0];
      }

      it('BE-1: a replayed batch creates no duplicate rows', async () => {
        const upload = await registeredUpload();
        const events = freshEvents(50);
        const ids = events.map((e) => e.event_id);
        const whole = encodeBatch(events, { agentVersion: 'e2e' });

        // The batch, the batch again, then a retry that overlaps half of it
        // with new events in a different order, two of them at once.
        const extra = freshEvents(25);
        const overlap = encodeBatch([...extra, ...events.slice(0, 25)].reverse(), {
          agentVersion: 'e2e',
        });
        for (const res of [await upload(whole), await upload(whole)]) {
          expect(res.status).toBe(200);
        }
        const both = await Promise.all([upload(overlap), upload(overlap)]);
        for (const res of both) expect(res.status).toBe(200);

        const all = [...ids, ...extra.map((e) => e.event_id)];
        expect(await rowsPerMsg(all)).toEqual({ msgs: '75', events: '75', worst: '1' });
      });

      it('BE-1: an oversized event arrives as event_rejected, and the rest of its batch lands', async () => {
        const upload = await registeredUpload();
        const events = freshEvents(3);
        // What the collector sends in place of an event too big to upload,
        // from the contracts fixture (#57).
        const rejected: TelemetryEvent = {
          ...fixture('event_rejected'),
          event_id: randomUUID(),
          occurred_at: new Date().toISOString(),
        };
        const request = encodeBatch([...events, rejected], { agentVersion: 'e2e' });
        // And an oversized record that reached ingest anyway, from a collector
        // without the check: ingest rejects that record alone as too_large.
        const oversized = Buffer.from(JSON.stringify({ pad: 'x'.repeat(70_000) })).toString(
          'base64',
        );
        request.resourceLogs[0]?.scopeLogs[0]?.logRecords.push({
          timeUnixNano: '0',
          body: { bytesValue: oversized },
        });

        const res = await upload(request);
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ partialSuccess: { rejectedLogRecords: 1 } });

        const ids = [...events.map((e) => e.event_id), rejected.event_id];
        expect(await rowsPerMsg(ids)).toEqual({ msgs: '4', events: '4', worst: '1' });
        const { rows: types } = await pool.query<{ event_type: string }>(
          'select event_type from app.event where msg_id = $1',
          [rejected.event_id],
        );
        expect(types).toEqual([{ event_type: 'event_rejected' }]);
        const { rows: rejections } = await pool.query<{ reason: string; payload_sha256: Buffer }>(
          `select r.reason, r.payload_sha256 from app.ingest_rejection r
           join app.ingest_batch b on b.id = r.batch_id and b.received_at = r.received_at
           where b.request_id = $1`,
          [res.headers.get(REQUEST_ID_HEADER)],
        );
        expect(rejections).toEqual([
          { reason: 'too_large', payload_sha256: createHash('sha256').update(oversized).digest() },
        ]);
      });
    });
    it('AG-1: the collector sends an event too big to upload as event_rejected, never itself', async () => {
      const { deviceId, oversizedId, uploaded, outcomes } = oversizedUpload;
      // The 413 for the event alone, then the replacement accepted.
      expect(outcomes.map((o) => o.kind)).toEqual(['too_large', 'accepted']);
      expect(uploaded).not.toContain(oversizedId);
      const rows = await query<{
        device_id: string;
        event_type: string;
        rejected_id: string | null;
        reason: string | null;
      }>(
        `select device_id, event_type,
                payload->'data'->'rejected'->>'event_id' as rejected_id,
                payload->'data'->'rejected'->>'reason' as reason
         from app.event where msg_id = any($1::uuid[])`,
        [[...uploaded, oversizedId]],
      );
      expect(rows).toEqual([
        {
          device_id: deviceId,
          event_type: EventType.EventRejected,
          rejected_id: oversizedId,
          reason: CollectorRejectReason.TooLarge,
        },
      ]);
    });
  });

  describe('harnesses', () => {
    it('AG-2: a Claude Code session with a subagent lands with the parent link set', async () => {
      const parent = '00000000-0000-4000-8000-0000000000c2';
      const events = await claudeCodeEvents('subagent');
      const sub = events.filter((e) => e.ext.fwcoach?.is_subagent === true);
      expect(sub.length).toBeGreaterThan(0);
      for (const event of sub) {
        expect(event.session.session_id).toBe(parent);
        expect(event.ext.fwcoach).toMatchObject({
          parent_session_id: parent,
          subagent_id: 'a0123456789abcdef',
        });
      }

      const res = await upload(events);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({});
    });

    // ingest-mock runs the memory store in CI, so this needs a stack with
    // Postgres behind it (/readyz says which store is live, see #41).
    it.skipIf(!stored)('AG-2: subagent events are stored with the parent link', async () => {
      const parent = '00000000-0000-4000-8000-0000000000c2';
      const events = await claudeCodeEvents('subagent');
      const sub = events.filter((e) => e.ext.fwcoach?.is_subagent === true);
      // Uploading again is safe: ingestion de-duplicates on msg_id.
      expect((await upload(events)).status).toBe(200);
      const pool = new pg.Pool({ connectionString: databaseUrl });
      try {
        const { rows } = await pool.query<{ session_id: string; payload: unknown }>(
          'select session_id, payload from app.event where msg_id = any($1::uuid[])',
          [sub.map((e) => e.event_id)],
        );
        expect(rows).toHaveLength(sub.length);
        for (const row of rows) {
          expect(row.session_id).toBe(parent);
          expect(JSON.stringify(row.payload)).toContain(`"parent_session_id":"${parent}"`);
        }
      } finally {
        await pool.end();
      }
    });

    it('AG-2: every Claude Code fixture case passes ingest validation with nothing rejected', async () => {
      expect(claudeCodeCases.length).toBeGreaterThan(0);
      const events = (await Promise.all(claudeCodeCases.map(claudeCodeEvents))).flat();
      expect(new Set(events.map((e) => e.event_type))).toEqual(
        new Set([
          EventType.SessionStart,
          EventType.SessionEnd,
          EventType.TokenUsage,
          EventType.PostToolUse,
          EventType.ToolFailed,
          EventType.CommandInvoked,
          EventType.AgentInvoked,
          EventType.ApiError,
          EventType.ContextCompacted,
          EventType.StopHooksRan,
          EventType.ModelFallback,
          EventType.TurnCompleted,
          EventType.ScheduledTaskFired,
        ]),
      );
      const res = await upload(events);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({});
    });
    it('AG-3: Cursor IDE and Cursor Agent sessions land as two separate harnesses', async () => {
      // Synthetic IDs. The IDE session also has a transcript, as Cursor 3.6
      // writes one for its own agent chats: it must land once, as cursor.
      const ideSession = '00000000-0000-4000-8000-0000000000e1';
      const cliSession = '00000000-0000-4000-8000-0000000000e2';
      const home = mkdtempSync(join(tmpdir(), 'fwcoach-e2e-ag3-'));
      try {
        const userDir = join(home, 'Cursor', 'User');
        mkdirSync(join(userDir, 'globalStorage'), { recursive: true });
        const db = new DatabaseSync(join(userDir, 'globalStorage', 'state.vscdb'));
        db.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
        const put = db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)');
        put.run(
          `composerData:${ideSession}`,
          JSON.stringify({
            _v: 16,
            createdAt: Date.UTC(2026, 9, 7, 11, 40, 0),
            fullConversationHeadersOnly: [{ bubbleId: 'b1', type: 2 }],
            modelConfig: { modelName: 'default' },
            workspaceIdentifier: { uri: { fsPath: '/home/dev/example-repo' } },
          }),
        );
        put.run(
          `bubbleId:${ideSession}:b1`,
          JSON.stringify({
            _v: 3,
            type: 2,
            createdAt: '2026-10-07T11:41:00.000Z',
            tokenCount: { inputTokens: 0, outputTokens: 0 },
            toolFormerData: { name: 'read_file_v2', status: 'completed', toolCallId: 't1' },
          }),
        );
        db.close();

        const transcripts = join(home, '.cursor', 'projects', 'home-dev-example-repo');
        const line = JSON.stringify({
          role: 'assistant',
          message: { content: [{ type: 'tool_use', name: 'Shell', input: {} }] },
        });
        for (const path of [
          join(transcripts, 'agent-transcripts', ideSession, `${ideSession}.jsonl`),
          join(transcripts, 'agent-transcripts', `${cliSession}.jsonl`),
        ]) {
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, `${line}\n`);
        }

        const signal = new AbortController().signal;
        const base = { harnessVersion: null, agentVersion: '0.1.0', deviceId: 'dev_E2E_AG3' };
        const ide = await new CursorAdapter({ userDir }).collect({ since: undefined, signal });
        const cli = await new CursorAgentAdapter({
          root: join(home, '.cursor'),
          ideUserDir: userDir,
        }).collect({ since: undefined, signal });
        const ideEvents = ide.observations.map((o) =>
          normalize(o, { ...base, harness: Harness.Cursor }),
        );
        const cliEvents = cli.observations.map((o) =>
          normalize(o, { ...base, harness: Harness.CursorAgent }),
        );

        expect(new Set(ideEvents.map((e) => e.session.session_id))).toEqual(new Set([ideSession]));
        expect(new Set(cliEvents.map((e) => e.session.session_id))).toEqual(new Set([cliSession]));
        for (const event of ideEvents) {
          expect(event.source.ide).toBe('cursor');
          expect(event.ext.fwcoach?.harness).toBeUndefined();
          expect(event.repo.name).toBe('example-repo');
        }
        for (const event of cliEvents) {
          expect(event.source.ide).toBe('cursor');
          expect(event.ext.fwcoach?.harness).toBe(Harness.CursorAgent);
        }
        // Chronological within each harness: the session starts first.
        expect(ideEvents.map((e) => e.event_type)).toEqual([
          EventType.SessionStart,
          EventType.PostToolUse,
        ]);

        const res = await upload([...ideEvents, ...cliEvents]);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({});
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
    it('AG-4: Kiro credits land as credits, with their source and spend time', async () => {
      const root = join(
        import.meta.dirname,
        '..',
        'packages',
        'collector',
        'fixtures',
        'kiro',
        'normal',
        'kiro',
      );
      const { observations } = await new KiroAdapter({ root }).collect({
        since: undefined,
        signal: new AbortController().signal,
      });
      const ctx = {
        harness: Harness.Kiro,
        harnessVersion: null,
        agentVersion: '0.1.0',
        deviceId: 'dev_E2E_AG4',
      };
      const events = observations.map((o) => normalize(o, ctx));
      const turns = events.filter((e) => e.event_type === EventType.TokenUsage);
      expect(turns.map((e) => e.ext.fwcoach?.credits)).toEqual([
        {
          amount: 0.0668,
          unit: 'credit',
          source: 'kiro:messages.jsonl#usage_summary',
          spent_at: '2026-11-20T10:00:08.000Z',
        },
        {
          amount: 0.0058,
          unit: 'credit',
          source: 'kiro:messages.jsonl#creditSplit.auxiliary',
          spent_at: '2026-11-20T10:00:06.000Z',
        },
        {
          amount: 0.4732,
          unit: 'credit',
          source: 'kiro:messages.jsonl#usage_summary',
          spent_at: '2026-11-20T10:10:08.000Z',
        },
        {
          amount: 0.0058,
          unit: 'credit',
          source: 'kiro:messages.jsonl#creditSplit.auxiliary',
          spent_at: '2026-11-20T10:10:06.000Z',
        },
      ]);
      // Credits are never turned into tokens: every token class is absent.
      for (const turn of turns) expect(turn.data).toMatchObject({ tokens: {} });

      const res = await upload(events);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({});
    });

    it('AG-4: a Kiro session with a subagent lands with credits and the parent link set', async () => {
      const parent = 'sess_00000000-0000-4000-8000-00000000a001';
      const subagent = '40000000-0000-4000-8000-00000000000b';
      const root = join(
        import.meta.dirname,
        '..',
        'packages',
        'collector',
        'fixtures',
        'kiro',
        'subagent',
        'kiro',
      );
      const { observations } = await new KiroAdapter({ root }).collect({
        since: undefined,
        signal: new AbortController().signal,
      });
      const ctx = {
        harness: Harness.Kiro,
        harnessVersion: null,
        agentVersion: '0.1.0',
        deviceId: 'dev_E2E_AG4',
      };
      const events = observations.map((o) => normalize(o, ctx));

      // Credits once, on the parent turn.
      const credited = events.filter((e) => e.ext.fwcoach?.credits !== undefined);
      expect(credited.map((e) => [e.session.session_id, e.ext.fwcoach?.credits?.unit])).toEqual([
        [parent, 'credit'],
      ]);
      // The subagent run is the parent's agent_invoked, and work inside it carries the link.
      const agents = events.filter((e) => e.event_type === EventType.AgentInvoked);
      expect(agents.length).toBeGreaterThan(0);
      for (const agent of agents) expect(agent.session.session_id).toBe(parent);
      const sub = events.filter((e) => e.ext.fwcoach?.is_subagent === true);
      expect(sub.length).toBeGreaterThan(0);
      for (const event of sub) {
        expect(event.session.session_id).toBe(parent);
        expect(event.ext.fwcoach).toMatchObject({ subagent_id: subagent });
      }

      const res = await upload(events);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({});
    });

    it('AG-4: an installed but never-invoked skill shows as installed with zero invocations, and a catalog skill reaches skill adoption', async () => {
      const home = mkdtempSync(join(tmpdir(), 'fwcoach-e2e-ag4-'));
      try {
        // A plugin with two skills, one of them invoked in AG-2's skill fixture session.
        const claude = join(home, '.claude');
        const put = (path: string, text: string) => {
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, text);
        };
        put(
          join(claude, 'settings.json'),
          JSON.stringify({ enabledPlugins: { 'example-plugin@mkt': true } }),
        );
        const skills = join(claude, 'plugins/cache/mkt/example-plugin/1.0.0/skills');
        put(join(skills, 'review/SKILL.md'), '---\nname: review\n---\nReview.\n');
        put(join(skills, 'lint/SKILL.md'), '---\nname: lint\n---\nLint.\n');
        // A skill of the engineer's own, which must never leave the machine by name.
        put(
          join(claude, 'skills/CANARY-own-skill/SKILL.md'),
          '---\nname: CANARY-own-skill\ndescription: CANARY description\n---\nOwn.\n',
        );
        const session = await claudeCodeEvents('skill');
        // The same session on disk in this home, so the local report can count it.
        cpSync(
          join(CLAUDE_CODE_FIXTURES, 'skill', 'claude', 'projects'),
          join(claude, 'projects'),
          {
            recursive: true,
          },
        );

        // Installed: the inventory snapshot carries both skills.
        const [scanner] = defaultScanners({ home });
        const inventory = () =>
          new InventoryAdapter({
            scanner: scanner!,
            device: { id: () => Promise.resolve('dev_E2E_AG4') },
            // On the day the rollup below rebuilds.
            now: () => new Date(`${rollupDate}T12:00:00Z`),
          });
        const { observations } = await inventory().collect({
          since: undefined,
          signal: new AbortController().signal,
        });
        const ctx = {
          harness: Harness.ClaudeCode,
          harnessVersion: null,
          agentVersion: '0.1.0',
          deviceId: 'dev_E2E_AG4',
        };
        const snapshot = observations.map((o) => normalize(o, ctx));
        const ids = snapshot.flatMap((e) => e.ext.fwcoach?.skills ?? []).map((s) => s.id);
        expect(ids).toEqual(['CANARY-own-skill', 'example-plugin:lint', 'example-plugin:review']);

        // What leaves the device at L1 (#201), through the daemon's own pass
        // with the catalog file loaded as `fwcoach run` loads it: the catalog
        // skill by name, the others as `custom`, nothing about the engineer's own skill.
        const catalogPath = join(home, 'catalog.json');
        writeFileSync(catalogPath, JSON.stringify({ names: ['example-plugin:review'] }));
        const logger = createLogger('silent');
        const buffer = new MemoryBuffer(1_000_000);
        const config = CollectorConfig.parse({
          ingestUrl: 'http://localhost:4318',
          stateDir: home,
          contentLevel: ContentLevel.L1,
          catalogPath,
        });
        const collected = await collectOnce(
          {
            config,
            adapters: [inventory()],
            buffer,
            uploader: { upload: () => Promise.reject(new Error('This test uploads itself.')) },
            logger,
            agentVersion: '0.1.0',
            device: {
              id: () => Promise.resolve('dev_E2E_AG4'),
              credentialExpiresAt: () => Promise.resolve(null),
            },
            cursors: new Map(),
            catalog: loadKnownCatalog(config.catalogPath, logger),
          },
          new AbortController().signal,
        );
        expect(collected).toEqual({ buffered: 1, dropped: 0 });
        const sendable = await buffer.peek({
          maxEvents: 10,
          maxBytes: 1_000_000,
          ides: config.uploadIdes,
        });
        const sentSkills = sendable.flatMap((e) => e.ext.fwcoach?.skills ?? []);
        expect(sentSkills.map((s) => [s.id, s.name, s.plugin])).toEqual([
          [NamePlaceholder.Custom, NamePlaceholder.Custom, null],
          [NamePlaceholder.Custom, NamePlaceholder.Custom, null],
          ['example-plugin:review', 'review', 'example-plugin'],
        ]);
        expect(JSON.stringify(sendable)).not.toContain('CANARY');
        // User and plugin were read in full, so the rollup can clear a removed skill.
        expect(sendable[0]?.ext.fwcoach?.complete_skill_scopes).toEqual(['user', 'plugin']);

        // Zero invocations: nothing in the session names lint, and the local report says so.
        const invoked = session
          .filter((e) => e.event_type === EventType.CommandInvoked)
          .map((e) => (e.data as { artifact: { name: string } }).artifact.name);
        expect(invoked).toContain('example-plugin:review');
        expect(invoked).not.toContain('example-plugin:lint');
        const report = await skillsCommand({
          home,
          workspaceRoots: [],
          signal: new AbortController().signal,
        });
        expect(report).toContain('example-plugin:lint  (plugin)');
        // The invoked one is listed as used, with its invocation count.
        const used = report.slice(report.indexOf('Most used'), report.indexOf('Never used'));
        expect(used).toMatch(/^ +[1-9]\d* {2}example-plugin:review$/m);

        // Installed reaches skill adoption: the catalog skill as a row of its
        // own, the custom ones not as a merged `custom` skill.
        const adoption = await withInventoryRolledUp(sendable, async () => {
          const res = await fetch(
            new URL(`/v1/skills/adoption?from=${rollupDate}&to=${nextDay(rollupDate)}`, apiUrl),
            {
              headers: { 'x-dev-engineer': 'synthetic-ag4-admin', 'x-dev-roles': 'platform_admin' },
            },
          );
          expect(res.status).toBe(200);
          return api.SkillAdoption.parse(await res.json());
        });
        expect(adoption.dataThrough).toBe(rollupDate);
        expect(adoption.skills).toContainEqual(
          expect.objectContaining({
            skillId: 'example-plugin:review',
            name: 'review',
            harness: Harness.ClaudeCode,
          }),
        );
        const names = adoption.skills.flatMap((row) => [row.skillId, row.name]);
        for (const placeholder of Object.values(NamePlaceholder)) {
          expect(names).not.toContain(placeholder);
        }
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
  });

  describe('rollups and cost', () => {
    describe('BE-3: upload through Postgres rollup', () => {
      const pool = new pg.Pool({ connectionString: databaseUrl });
      afterAll(() => pool.end());

      it('BE-3: daily rollups match the totals of the raw events', async () => {
        const { result } = await uploadAndRollUp(pool, [10]);
        expect(result).toEqual([{ total: '10', child: null }]);
      });

      it('BE-3: subagent tokens count inside the parent session and are broken out', async () => {
        const { result, sessions, session } = await uploadAndRollUp(pool, [100, 30]);
        expect(result).toEqual([{ total: '130', child: '30' }]);
        expect(sessions).toEqual([{ session_id: session }]);
      });
    });

    describe('BE-4: cost through Postgres rollup', () => {
      const pool = new pg.Pool({ connectionString: databaseUrl });
      afterAll(() => pool.end());

      it('BE-4: cost is null with a reason when no rate exists, never zero', async () => {
        await withModelDay(pool, `synthetic-unpriced-${randomUUID()}`, async ({ cost }) => {
          expect(await cost()).toEqual([
            { cost_usd: null, cost_coverage: '0', cost_unpriced_reason: 'no_price_for_model' },
          ]);
        });
      });

      it('BE-4: pricing a model recomputes rollup cost and leaves raw events untouched', async () => {
        // price_book and model_alias are append-only, and turning an unpriced
        // day into a priced one takes a new row. The price rows are fixed, so
        // a rerun adds none; each run adds one alias for its own model ID.
        // reprice.int.test.ts covers the queue a price_book insert fills.
        await pool.query(
          `insert into app.price_book
             (kind, key, token_class, unit_price_usd, unit, source, effective_from, effective_to)
           select 'token', $1, v.token_class, v.price, 'per_1m_tokens', $2, $3::date, null
           from (values ('input', 3), ('output', 15)) v(token_class, price)
           where not exists (
             select 1 from app.price_book p
             where p.kind = 'token' and p.key = $1 and p.token_class = v.token_class
               and p.effective_from = $3::date)`,
          [E2E_PRICE_KEY, E2E_PRICE_SOURCE, E2E_PRICE_FROM],
        );
        const model = `synthetic-priced-${randomUUID()}`;
        await withModelDay(pool, model, async ({ cost, rawEvents, rollUp }) => {
          expect((await cost())[0]?.cost_usd).toBeNull();
          const before = await rawEvents();
          expect(before).toHaveLength(2);

          // Mapping this run's model ID to the fixed price key queues the
          // rolled-up days, and the next rollup run reprices them.
          await pool.query(
            'insert into app.model_alias (alias, price_key, source) values ($1, $2, $3)',
            [model, E2E_PRICE_KEY, E2E_PRICE_SOURCE],
          );
          await rollUp(['--dirty']);

          // Two events, each a million input at $3 and a million output at $15.
          expect(await cost()).toEqual([
            { cost_usd: '36', cost_coverage: '1', cost_unpriced_reason: null },
          ]);
          expect(await rawEvents()).toEqual(before);
        });
      });
    });

    describe.runIf(stored)('BE-4: fleet health', () => {
      const admin = { 'x-dev-engineer': 'synthetic-e2e-admin', 'x-dev-roles': 'platform_admin' };
      async function health(): Promise<api.FleetHealth> {
        const res = await fetch(`${apiUrl}/v1/fleet/health`, { headers: admin });
        expect(res.status).toBe(200);
        return api.FleetHealth.parse(await res.json());
      }

      it('BE-4: fleet health shows agent versions and ingest failure rates', async () => {
        const version = `0.0.0-e2e-${randomUUID().slice(0, 8)}`;
        const request = encodeBatch(freshEvents(2), { agentVersion: version });
        request.resourceLogs[0]?.scopeLogs[0]?.logRecords.push({
          timeUnixNano: '0',
          body: { bytesValue: Buffer.from('{}').toString('base64') },
        });
        const before = await health();

        const res = await (await registeredUpload())(request);
        expect(res.status).toBe(200);
        const after = await health();

        expect(after.agentVersions).toContainEqual({ version, devices: 1 });
        const invalid = (h: api.FleetHealth) =>
          h.rejections.find((r) => r.reason === 'invalid_schema')?.count ?? 0;
        expect(invalid(after) - invalid(before)).toBe(1);
        const today = new Date().toISOString().slice(0, 10);
        const uploads = (h: api.FleetHealth) => h.uploads.find((u) => u.day === today);
        expect((uploads(after)?.batches ?? 0) - (uploads(before)?.batches ?? 0)).toBe(1);
        expect((uploads(after)?.rejected ?? 0) - (uploads(before)?.rejected ?? 0)).toBe(1);
      });
    });
  });

  describe('access', () => {
    // The run's org, loaded into the directory tables the API reads. Its
    // reorg is on DAY: one team moves to a lead in another department.
    const owner = new pg.Client({ connectionString: databaseUrl });
    let rows: OrgRows;
    let movers: { employeeId: string; oldLead: string; newLead: string }[];
    let top: string;
    let peer: string;

    const addDays = (day: string, n: number) =>
      new Date(Date.parse(day) + n * 86_400_000).toISOString().slice(0, 10);
    /** Ends the day before the reorg. */
    const before = () => `from=${addDays(DAY, -7)}&to=${DAY}`;
    /** The reorg day alone. */
    const after = () => `from=${DAY}&to=${addDays(DAY, 1)}`;
    const engineer = (subject: string, range: string, viewer: string) =>
      fetch(new URL(`/v1/engineers/${subject}?${range}`, apiUrl), {
        headers: { 'x-dev-engineer': viewer },
      });
    const accessLog = async (subject: string) => {
      // Views happen today, the day after DAY.
      const res = await fetch(
        new URL(
          `/v1/admin/access-log?from=${DAY}&to=${addDays(DAY, 2)}&subject=${subject}`,
          apiUrl,
        ),
        { headers: { 'x-dev-engineer': top, 'x-dev-roles': 'platform_admin' } },
      );
      expect(res.status).toBe(200);
      return api.AccessLog.parse(await res.json());
    };

    beforeAll(async () => {
      await owner.connect();
      rows = await seedOrg(owner, org);
      const reorg = Date.parse(`${DAY}T00:00:00Z`);
      movers = org
        .filter((p) => p.effectiveFrom.getTime() === reorg)
        .map((moved) => {
          const first = org.find((p) => p.employeeId === moved.employeeId);
          if (first?.managerId == null || moved.managerId === null) {
            throw new Error(`syntheticOrg moved ${moved.employeeId} without a manager each side.`);
          }
          return {
            employeeId: moved.employeeId,
            oldLead: first.managerId,
            newLead: moved.managerId,
          };
        });
      const managers = new Set(org.flatMap((p) => p.managerId ?? []));
      const roots = org.filter((p) => p.managerId === null);
      const moved = new Set(movers.map((m) => m.employeeId));
      const others = org.filter((p) => !managers.has(p.employeeId) && !moved.has(p.employeeId));
      if (movers.length === 0 || roots.length !== 1 || others[0] === undefined) {
        throw new Error('syntheticOrg needs one root, a reorg on DAY and an engineer who stays.');
      }
      top = roots[0]?.employeeId ?? '';
      peer = others[0].employeeId;
    });
    afterAll(async () => {
      // access_log is append-only and keeps its rows; they name only synthetic IDs.
      await unseedOrg(owner, rows);
      await owner.end();
    });

    it('BE-2: a manager sees their subtree, including the team that moved in the reorg, only from the reorg date', async () => {
      for (const { employeeId, oldLead, newLead } of movers) {
        const statuses = {
          newBefore: (await engineer(employeeId, before(), newLead)).status,
          newAfter: (await engineer(employeeId, after(), newLead)).status,
          oldBefore: (await engineer(employeeId, before(), oldLead)).status,
          oldAfter: (await engineer(employeeId, after(), oldLead)).status,
          topBefore: (await engineer(employeeId, before(), top)).status,
          topAfter: (await engineer(employeeId, after(), top)).status,
        };
        expect(statuses).toEqual({
          newBefore: 403,
          newAfter: 200,
          oldBefore: 200,
          oldAfter: 403,
          topBefore: 200,
          topAfter: 200,
        });
      }
    });

    it('BE-2: a non-manager gets 403 on another engineer', async () => {
      const [mover] = movers;
      if (mover === undefined) throw new Error('No mover.');
      const viewed = (await accessLog(mover.employeeId)).total;
      for (const subject of [mover.employeeId, mover.newLead, top, 'syn-nobody']) {
        const res = await engineer(subject, after(), peer);
        expect(res.status).toBe(403);
        api.Problem.parse(await res.json());
      }
      // A refused view is not a view.
      expect((await accessLog(mover.employeeId)).total).toBe(viewed);
    });

    it('BE-2: every individual view writes an access_log row an admin can read', async () => {
      const [mover] = movers;
      if (mover === undefined) throw new Error('No mover.');
      const viewed = (await accessLog(mover.employeeId)).total;
      const res = await engineer(mover.employeeId, after(), mover.newLead);
      expect(res.status).toBe(200);
      api.EngineerDetail.parse(await res.json());

      const log = await accessLog(mover.employeeId);
      expect(log.total).toBe(viewed + 1);
      expect(log.entries[0]).toMatchObject({
        viewer: { id: mover.newLead },
        subject: { id: mover.employeeId },
        route: '/v1/engineers/{engineerId}',
      });
    });
  });
});
