import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import {
  DEVICE_REGISTER_PATH,
  DeviceRegistration,
  encodeBatch,
  OTLP_LOGS_PATH,
  REQUEST_ID_HEADER,
  TelemetryEvent,
  type OtlpLogsRequest,
} from '@fwcoach/contracts';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * The spec 7.7 acceptance run, automated. Assumes the compose stack is up:
 * `docker compose up -d --wait`. AG-1 owns the runner and the synthetic day
 * of traffic every block below starts from.
 *
 * Each todo is one acceptance criterion, tagged with the ticket that owns it.
 * The owner turns it into a real test as part of their ticket. Do not delete one.
 */
const ingestUrl = process.env['INGEST_URL'] ?? 'http://localhost:4318';
const dbUrl = process.env['APP_DATABASE_URL'];

async function storesInPostgres(): Promise<boolean> {
  const res = await fetch(`${ingestUrl}/readyz`).catch(() => null);
  if (!res?.ok) return false;
  return ((await res.json()) as { store?: string }).store === 'postgres';
}
const stored = dbUrl !== undefined && (await storesInPostgres());

const require = createRequire(import.meta.url);
const fixture = (name: string) =>
  TelemetryEvent.parse(
    JSON.parse(
      readFileSync(require.resolve(`@fwcoach/contracts/fixtures/v2/${name}.json`), 'utf8'),
    ),
  );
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
  const res = await fetch(`${ingestUrl}${DEVICE_REGISTER_PATH}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer e2e-pipeline-registration-${randomUUID()}`,
      'content-type': 'application/json',
    },
    body: '{}',
  });
  const { credential } = DeviceRegistration.parse(await res.json());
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
        // What the collector sends in place of an event too big to upload.
        const rejected = {
          ...fixture('sessionStart'),
          event_type: 'event_rejected',
          event_id: randomUUID(),
          occurred_at: new Date().toISOString(),
          // The shape AG-1 proposes in #57 (EventRejectedData): identity and
          // size of the event it gave up on, never its content.
          data: {
            rejected: {
              event_id: randomUUID(),
              event_type: 'post_tool_use',
              bytes: 1_200_000,
              reason: 'too_large',
            },
          },
        } as unknown as TelemetryEvent;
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
    it.todo('AG-2: a Claude Code session with a subagent lands with the parent link set');
    it.todo('AG-3: Cursor IDE and Cursor Agent sessions land as two separate harnesses');
    it.todo('AG-4: Kiro credits land as credits, with their source and spend time');
    it.todo('AG-4: an installed but never-invoked skill shows as installed with zero invocations');
  });

  describe('rollups and cost', () => {
    it.todo('BE-3: daily rollups match the totals of the raw events');
    it.todo('BE-3: subagent tokens count inside the parent session and are broken out');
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
