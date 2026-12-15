import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { ClaudeCodeAdapter, normalize } from '@fwcoach/collector';
import {
  DEVICE_REGISTER_PATH,
  DeviceRegistration,
  decodeBatch,
  encodeBatch,
  EventType,
  Harness,
  OTLP_LOGS_PATH,
  REQUEST_ID_HEADER,
  TelemetryEvent,
  type OtlpLogsRequest,
} from '@fwcoach/contracts';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

const databaseUrl = process.env['DATABASE_URL'];
const ingestUrl = process.env['INGEST_URL'] ?? 'http://localhost:4318';
const require = createRequire(import.meta.url);
const fixture = (name: string) =>
  TelemetryEvent.parse(
    JSON.parse(
      readFileSync(require.resolve(`@fwcoach/contracts/fixtures/v2/${name}.json`), 'utf8'),
    ),
  );
const tokenUsage = fixture('token_usage');
const run = promisify(execFile);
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
  const worker = new URL(databaseUrl ?? '');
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

const dbUrl = process.env['APP_DATABASE_URL'];

async function storesInPostgres(): Promise<boolean> {
  const res = await fetch(`${ingestUrl}/readyz`).catch(() => null);
  if (!res?.ok) return false;
  return ((await res.json()) as { store?: string }).store === 'postgres';
}

// Decided once, before the suite is collected, so a skipped Postgres check
// shows up as skipped in the report instead of passing silently.
const postgres = dbUrl !== undefined && (await storesInPostgres());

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
async function claudeCodeEvents(fixture: string): Promise<TelemetryEvent[]> {
  const root = join(CLAUDE_CODE_FIXTURES, fixture, 'claude');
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

// A device of its own per upload, registered through the device flow (BE-1).
async function upload(events: TelemetryEvent[]): Promise<Response> {
  const credential = await registerDevice();
  return fetch(`${ingestUrl}${OTLP_LOGS_PATH}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
    body: JSON.stringify(encodeBatch(events, { agentVersion: '0.1.0' })),
  });
}

/**
 * The spec 7.7 acceptance run, automated. Assumes the compose stack is up:
 * `docker compose up -d --wait`. AG-1 owns the runner and the synthetic day
 * of traffic every block below starts from.
 *
 * Each todo is one acceptance criterion, tagged with the ticket that owns it.
 * The owner turns it into a real test as part of their ticket. Do not delete one.
 */
const dbUrl = process.env['APP_DATABASE_URL'];

async function storesInPostgres(): Promise<boolean> {
  const res = await fetch(`${ingestUrl}/readyz`).catch(() => null);
  if (!res?.ok) return false;
  return ((await res.json()) as { store?: string }).store === 'postgres';
}
const stored = dbUrl !== undefined && (await storesInPostgres());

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

// Until AG-1's runner, BE-1's blocks register a device of their own, as a
// collector does on first run.
async function registeredUpload(): Promise<(body: OtlpLogsRequest) => Promise<Response>> {
  const credential = await registerDevice();
  return (body) =>
    fetch(`${ingestUrl}${OTLP_LOGS_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
}

describe('end to end', () => {
  describe('collector and ingest', () => {
    it.todo('AG-1: ten synthetic engineers in three departments upload a day of traffic');
    it.todo('AG-1: no event in Postgres carries prompt text or a file path');

    describe.runIf(stored)('BE-1, in Postgres', () => {
      const pool = new pg.Pool({ connectionString: dbUrl });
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
    it.todo('AG-1: the collector sends an event too big to upload as event_rejected, never itself');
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
    it.skipIf(!postgres)('AG-2: subagent events are stored with the parent link', async () => {
      const parent = '00000000-0000-4000-8000-0000000000c2';
      const events = await claudeCodeEvents('subagent');
      const sub = events.filter((e) => e.ext.fwcoach?.is_subagent === true);
      // Uploading again is safe: ingestion de-duplicates on msg_id.
      expect((await upload(events)).status).toBe(200);
      const pool = new pg.Pool({ connectionString: dbUrl });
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
        ]),
      );
      const res = await upload(events);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({});
    });
    it.todo('AG-3: Cursor IDE and Cursor Agent sessions land as two separate harnesses');
    it.todo('AG-4: Kiro credits land as credits, with their source and spend time');
    it.todo('AG-4: an installed but never-invoked skill shows as installed with zero invocations');
  });

  describe('rollups and cost', () => {
    describe.runIf(databaseUrl)('BE-3: upload through Postgres rollup', () => {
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
    it.todo('BE-4: cost is null with a reason when no rate exists, never zero');
    it.todo('BE-4: changing a price changes rollup cost and leaves raw events untouched');
    it.todo('BE-4: fleet health shows agent versions and ingest failure rates');
  });

  describe('access', () => {
    it.todo(
      'BE-2: a manager sees their subtree, including the team that moved in the reorg, only from the reorg date',
    );
    it.todo('BE-2: a non-manager gets 403 on another engineer');
    it.todo('BE-2: every individual view writes an access_log row an admin can read');
  });
});
