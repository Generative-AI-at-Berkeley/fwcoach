import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import {
  DEVICE_REGISTER_PATH,
  DeviceRegistration,
  decodeBatch,
  encodeBatch,
  OTLP_LOGS_PATH,
  REQUEST_ID_HEADER,
  TelemetryEvent,
} from '@fwcoach/contracts';
import { fromFetch, parseProblem } from '@fwcoach/testkit';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * Ingest idempotency and rejection, over HTTP against the compose stack's
 * ingest-mock. The HTTP answers are live today. Whether a row was stored
 * once is a Postgres question, and ingest-mock keeps events in memory until
 * BE-1 lands PostgresEventStore, so those checks switch on by themselves
 * once ingest-mock's /readyz reports `store: "postgres"`. Checking for the
 * tables instead turned them on too early: BE-1's migrations merge before
 * the store that writes to them.
 */
const ingestUrl = process.env['INGEST_URL'] ?? 'http://localhost:4318';
// The owner: the ingest login cannot read events back, and the API's sees
// only a caller's own rows (row-level security).
const dbUrl = process.env['DATABASE_URL'];

const require = createRequire(import.meta.url);
const event = TelemetryEvent.parse(
  JSON.parse(
    readFileSync(require.resolve('@fwcoach/contracts/fixtures/v2/sessionStart.json'), 'utf8'),
  ),
);
const batch = encodeBatch([event], { agentVersion: '0.1.0' });
const decoded = decodeBatch(batch)[0];
const msgId = decoded?.ok ? decoded.message.msg_id : '';

// A device of its own, registered through the device flow as a collector
// would, so this suite never collides with another test's device.
const registered = await fetch(`${ingestUrl}${DEVICE_REGISTER_PATH}`, {
  method: 'POST',
  headers: {
    authorization: `Bearer e2e-ingest-registration-${randomUUID()}`,
    'content-type': 'application/json',
  },
  body: '{}',
});
const { credential } = DeviceRegistration.parse(await registered.json());
const headers = { authorization: `Bearer ${credential}`, 'content-type': 'application/json' };
const post = (body: unknown) =>
  fetch(`${ingestUrl}${OTLP_LOGS_PATH}`, { method: 'POST', headers, body: JSON.stringify(body) });

async function storesInPostgres(): Promise<boolean> {
  const res = await fetch(`${ingestUrl}/readyz`);
  if (!res.ok) return false;
  const body = (await res.json()) as { store?: string };
  return body.store === 'postgres';
}
const stored = dbUrl !== undefined && (await storesInPostgres());

// A batch with one event of its own, dated now so it is inside the window.
const freshBatch = () =>
  encodeBatch([{ ...event, event_id: randomUUID(), occurred_at: new Date().toISOString() }], {
    agentVersion: '0.1.0',
  });

interface BatchRow {
  id: string;
  records: string;
  accepted: string;
  duplicates: string;
  rejected: string;
  status: string;
}

// The ingest_batch row for one upload, found by the request ID it answered with.
async function batchRow(pool: pg.Pool, res: Response): Promise<BatchRow | undefined> {
  const { rows } = await pool.query<BatchRow>(
    `select id, records::text, accepted::text, duplicates::text, rejected::text, status
     from app.ingest_batch where request_id = $1`,
    [res.headers.get(REQUEST_ID_HEADER)],
  );
  return rows[0];
}

describe('ingest', () => {
  describe('a replayed batch', () => {
    it('is accepted both times with no rejections, as the collector retries', async () => {
      for (let i = 0; i < 2; i++) {
        const res = await post(batch);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({});
      }
    });

    describe.runIf(stored)('in Postgres (BE-1)', () => {
      const pool = new pg.Pool({ connectionString: dbUrl });
      afterAll(() => pool.end());

      it('claims the msg_id once and stores one event row', async () => {
        await post(batch);
        const { rows } = await pool.query<{ msgs: string; events: string }>(
          `select (select count(*) from app.ingest_msg where msg_id = $1) as msgs,
                  (select count(*) from app.event where msg_id = $1) as events`,
          [msgId],
        );
        expect(rows[0]).toEqual({ msgs: '1', events: '1' });
      });

      it('records the second upload as duplicates, not accepted, in ingest_batch', async () => {
        const fresh = freshBatch();
        const first = await batchRow(pool, await post(fresh));
        const second = await batchRow(pool, await post(fresh));
        expect(first).toMatchObject({ records: '1', accepted: '1', duplicates: '0', status: 'ok' });
        expect(second).toMatchObject({
          records: '1',
          accepted: '0',
          duplicates: '1',
          status: 'ok',
        });
      });
    });
  });

  describe('an invalid record', () => {
    it('is counted as rejected and the good record in its batch still lands', async () => {
      const bad = structuredClone(batch);
      // Valid base64 JSON that is not a delivery message: invalid_schema.
      bad.resourceLogs[0]!.scopeLogs[0]!.logRecords.push({
        timeUnixNano: '0',
        body: { bytesValue: Buffer.from('{}').toString('base64') },
      });
      const res = await post(bad);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ partialSuccess: { rejectedLogRecords: 1 } });
    });

    it('answers a body that is not OTLP at all with a 400 problem', async () => {
      const res = await fromFetch(await post({ not: 'otlp' }));
      expect(res.statusCode).toBe(400);
      parseProblem(res);
    });

    describe.runIf(stored)('in Postgres (BE-1)', () => {
      const pool = new pg.Pool({ connectionString: dbUrl });
      afterAll(() => pool.end());
      const invalid = Buffer.from('{}').toString('base64');

      async function postWithInvalid(): Promise<BatchRow> {
        const bad = freshBatch();
        bad.resourceLogs[0]!.scopeLogs[0]!.logRecords.push({
          timeUnixNano: '0',
          body: { bytesValue: invalid },
        });
        const row = await batchRow(pool, await post(bad));
        if (row === undefined) throw new Error('No ingest_batch row for the upload.');
        return row;
      }

      it('writes an ingest_rejection row with reason invalid_schema and payload_sha256, never the payload', async () => {
        const batchRowFound = await postWithInvalid();
        expect(batchRowFound).toMatchObject({ records: '2', accepted: '1', rejected: '1' });
        expect(batchRowFound.status).toBe('partial');
        const { rows } = await pool.query(
          `select record_index::text, reason, encode(payload_sha256, 'hex') as sha
           from app.ingest_rejection where batch_id = $1`,
          [batchRowFound.id],
        );
        expect(rows).toEqual([
          {
            record_index: '1',
            reason: 'invalid_schema',
            sha: createHash('sha256').update(invalid).digest('hex'),
          },
        ]);
        const columns = await pool.query<{ name: string }>(
          `select column_name as name from information_schema.columns
           where table_schema = 'app' and table_name = 'ingest_rejection'`,
        );
        expect(columns.rows.map((c) => c.name)).not.toContain('payload');
      });

      it('rejects a record over the size limit as too_large and stores the rest', async () => {
        const big = encodeBatch(
          [
            { ...event, event_id: randomUUID(), occurred_at: new Date().toISOString() },
            {
              ...event,
              event_id: randomUUID(),
              occurred_at: new Date().toISOString(),
              msg: 'x'.repeat(70_000),
            },
          ],
          { agentVersion: '0.1.0' },
        );
        const row = await batchRow(pool, await post(big));
        expect(row).toMatchObject({
          records: '2',
          accepted: '1',
          rejected: '1',
          status: 'partial',
        });
        const { rows } = await pool.query<{ reason: string }>(
          'select reason from app.ingest_rejection where batch_id = $1',
          [row?.id],
        );
        expect(rows).toEqual([{ reason: 'too_large' }]);
      });

      it('leaves no app.event row for a rejected record', async () => {
        const { id } = await postWithInvalid();
        const { rows } = await pool.query<{ events: string }>(
          'select count(*)::text as events from app.event where batch_id = $1',
          [id],
        );
        expect(rows[0]?.events).toBe('1');
      });
    });
  });
});
