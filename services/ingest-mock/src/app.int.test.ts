import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { encodeBatch, TelemetryEvent, type OtlpLogsRequest } from '@fwcoach/contracts';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

import { buildApp } from './app.js';
import { PostgresEventStore } from './store/postgres-store.js';

// The upload path end to end against Postgres, as the service user. The
// memory store accepts strings Postgres refuses, so some failures only show here.
const url = process.env['INGEST_DATABASE_URL'];
const ownerUrl = process.env['DATABASE_URL'];

const require = createRequire(import.meta.url);
const template = TelemetryEvent.parse(
  JSON.parse(
    readFileSync(require.resolve('@fwcoach/contracts/fixtures/v2/sessionStart.json'), 'utf8'),
  ),
);
const auth = { authorization: 'Bearer dev_INT' };

function event(sessionId = template.session.session_id): TelemetryEvent {
  return {
    ...template,
    event_id: randomUUID(),
    occurred_at: new Date().toISOString(),
    session: { ...template.session, session_id: sessionId },
  };
}

function msgIds(batch: OtlpLogsRequest): string[] {
  return batch.resourceLogs[0]!.scopeLogs[0]!.logRecords.map(
    (r) =>
      (JSON.parse(Buffer.from(r.body.bytesValue, 'base64').toString('utf8')) as { msg_id: string })
        .msg_id,
  );
}

describe.runIf(url && ownerUrl)('POST /v1/logs against Postgres', () => {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const owner = new pg.Pool({ connectionString: ownerUrl, max: 2 });
  afterAll(async () => {
    await pool.end();
    await owner.end();
  });

  const app = buildApp({
    store: new PostgresEventStore(pool),
    logger: false,
    devTokens: ['dev_INT'],
  });

  async function rejectionsFor(batchId: string) {
    const { rows } = await owner.query<{ reason: string; record_index: string }>(
      'select reason, record_index::text from app.ingest_rejection where batch_id = $1 order by record_index',
      [batchId],
    );
    return rows;
  }

  async function lastBatch(requestId: string) {
    const { rows } = await owner.query<{ id: string; accepted: number; rejected: number }>(
      'select id, accepted::int, rejected::int from app.ingest_batch where request_id = $1',
      [requestId],
    );
    return rows[0];
  }

  it('AC3: one invalid record is rejected with a row, and the rest of the batch is stored', async () => {
    const batch = encodeBatch([event(), event()], { agentVersion: 'int' });
    batch.resourceLogs[0]!.scopeLogs[0]!.logRecords.push({
      timeUnixNano: '0',
      body: { bytesValue: Buffer.from('{}').toString('base64') },
    });
    const good = msgIds(batch).slice(0, 2);

    const res = await app.inject({
      method: 'POST',
      url: '/v1/logs',
      headers: auth,
      payload: batch,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ partialSuccess: { rejectedLogRecords: 1 } });
    const stored = await owner.query('select 1 from app.event where msg_id = any($1::uuid[])', [
      good,
    ]);
    expect(stored.rowCount).toBe(2);
    const row = await lastBatch(res.headers['x-request-id'] as string);
    expect(row).toMatchObject({ accepted: 2, rejected: 1 });
    expect(await rejectionsFor(row!.id)).toEqual([{ reason: 'invalid_schema', record_index: '2' }]);
  });

  // Postgres text and jsonb cannot hold U+0000, and jsonb refuses a lone
  // surrogate. Before the fix the insert failed with 22P05 and the whole
  // batch answered 500, which the collector resends forever.
  it.each([
    ['a NUL character', 'session\u0000id'],
    ['a lone surrogate', 'session\ud800id'],
  ])('rejects a record carrying %s and stores the rest', async (_name, sessionId) => {
    const batch = encodeBatch([event(), event(sessionId)], { agentVersion: 'int' });
    const [good, bad] = msgIds(batch);

    const res = await app.inject({
      method: 'POST',
      url: '/v1/logs',
      headers: auth,
      payload: batch,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ partialSuccess: { rejectedLogRecords: 1 } });
    const stored = await owner.query<{ id: string }>(
      'select msg_id::text as id from app.event where msg_id = any($1::uuid[])',
      [[good, bad]],
    );
    expect(stored.rows.map((r) => r.id)).toEqual([good]);
    const row = await lastBatch(res.headers['x-request-id'] as string);
    expect(await rejectionsFor(row!.id)).toEqual([{ reason: 'invalid_schema', record_index: '1' }]);
  });

  // Retention drops partitions under an ACCESS EXCLUSIVE lock, and the
  // service role has a lock_timeout. Nothing was committed, so the answer is
  // the 503 the collector waits out, not a 500 logged as a server fault.
  it('answers 503 with Retry-After when a lock or statement timeout aborts the upload', async () => {
    const impatient = new pg.Pool({
      connectionString: url,
      max: 1,
      options: '-c lock_timeout=200',
    });
    const locker = await owner.connect();
    try {
      const app503 = buildApp({
        store: new PostgresEventStore(impatient),
        logger: false,
        devTokens: ['dev_INT'],
      });
      const batch = encodeBatch([event()], { agentVersion: 'int' });
      // Partitions first, so the lock below is the only thing in the way.
      await app503.inject({ method: 'POST', url: '/v1/logs', headers: auth, payload: batch });
      await locker.query('begin');
      await locker.query('lock table app.ingest_msg in access exclusive mode');

      const res = await app503.inject({
        method: 'POST',
        url: '/v1/logs',
        headers: auth,
        payload: encodeBatch([event()], { agentVersion: 'int' }),
      });

      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBeDefined();
    } finally {
      await locker.query('rollback');
      locker.release();
      await impatient.end();
    }
  });
});
