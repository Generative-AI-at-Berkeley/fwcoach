import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { TelemetryEvent, wrap, type DeliveryMessage } from '@fwcoach/contracts';
import fc from 'fast-check';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

import { createPool } from './pool.js';
import { PostgresEventStore } from './postgres-store.js';
import { StoreUnavailableError } from './types.js';

// Runs as the service user against a migrated database (CI's db job). Every
// message gets a fresh msg_id, so tests never see each other's rows. Random
// IDs are fine here: the eventId() rule is for the collector, where IDs must
// be stable across re-reads.
const url = process.env['APP_DATABASE_URL'];
// The owner, for the one test that drops a partition the way retention does.
const ownerUrl = process.env['DATABASE_URL'];

const require = createRequire(import.meta.url);
const template = TelemetryEvent.parse(
  JSON.parse(
    readFileSync(require.resolve('@fwcoach/contracts/fixtures/v2/sessionStart.json'), 'utf8'),
  ),
);

function message(occurredAt = '2026-12-05T10:00:00.000Z', id = randomUUID()): DeliveryMessage {
  return wrap({ ...template, event_id: id, occurred_at: occurredAt });
}

describe.runIf(url)('PostgresEventStore', () => {
  const pool = new pg.Pool({ connectionString: url, max: 8 });
  const store = new PostgresEventStore(pool);
  afterAll(() => pool.end());

  async function stored(ids: readonly string[]): Promise<{ msgs: string[]; events: string[] }> {
    const msgs = await pool.query<{ id: string }>(
      'select msg_id::text as id from app.ingest_msg where msg_id = any($1::uuid[])',
      [ids],
    );
    const events = await pool.query<{ id: string }>(
      'select msg_id::text as id from app.event where msg_id = any($1::uuid[])',
      [ids],
    );
    return { msgs: msgs.rows.map((r) => r.id).sort(), events: events.rows.map((r) => r.id).sort() };
  }

  it('stores a batch once and reports a replay as duplicates', async () => {
    const batch = [message(), message()];
    expect(await store.store('dev_store_test', batch)).toMatchObject({
      inserted: 2,
      duplicates: 0,
    });
    expect(await store.store('dev_store_test', batch)).toMatchObject({
      inserted: 0,
      duplicates: 2,
    });
    const ids = batch.map((m) => m.msg_id);
    expect(await stored(ids)).toEqual({ msgs: [...ids].sort(), events: [...ids].sort() });
  });

  it('counts a msg_id repeated inside one batch once', async () => {
    const one = message();
    expect(await store.store('dev_store_test', [one, one, one])).toMatchObject({
      inserted: 1,
      duplicates: 2,
    });
  });

  it('maps the columns BE-3 reads from the payload', async () => {
    const m = message('2026-12-05T10:00:00+05:30');
    await store.store('dev_store_test', [m]);
    const { rows } = await pool.query(
      `select device_id, harness, event_type, session_id, occurred_at, payload->>'event_id' as id
       from app.event where msg_id = $1`,
      [m.msg_id],
    );
    expect(rows[0]).toEqual({
      device_id: 'dev_store_test',
      harness: m.payload.source.ide,
      event_type: m.payload.event_type,
      session_id: m.payload.session.session_id,
      occurred_at: new Date('2026-12-05T04:30:00Z'),
      id: m.msg_id,
    });
  });

  it('takes engineer_id from the upload, which comes from the device, never the payload', async () => {
    const withEngineer = message();
    const without = message();
    await store.store('dev_store_test', [withEngineer], {
      rejections: [],
      engineerId: 'E-STORE-1',
    });
    await store.store('dev_store_test', [without]);
    const { rows } = await pool.query<{ msg_id: string; engineer_id: string | null }>(
      'select msg_id, engineer_id from app.event where msg_id = any($1) order by engineer_id',
      [[withEngineer.msg_id, without.msg_id]],
    );
    expect(rows).toEqual([
      { msg_id: withEngineer.msg_id, engineer_id: 'E-STORE-1' },
      { msg_id: without.msg_id, engineer_id: null },
    ]);
  });

  it('stores an event in a month with no partition yet, using the UTC month', async () => {
    // 23:30 on Mar 31 at -05:00 is April in UTC.
    const year = 2200 + Math.floor(Math.random() * 700);
    const m = message(`${year}-03-31T23:30:00-05:00`);
    expect(await store.store('dev_store_test', [m])).toMatchObject({ inserted: 1, duplicates: 0 });
    const { rows } = await pool.query<{ part: string }>(
      'select tableoid::regclass::text as part from app.event where msg_id = $1',
      [m.msg_id],
    );
    expect(rows[0]?.part).toBe(`app.event_${year}_04`);
  });

  it('writes one ingest_batch row with the counts and tags every event with it', async () => {
    const batch = [message(), message()];
    const result = await store.store('dev_store_test', [...batch, batch[0]!], {
      rejections: [],
      agentVersion: '0.1.0',
      requestId: 'req-batch-row-test',
    });
    expect(result).toMatchObject({ inserted: 2, duplicates: 1 });
    const { rows } = await pool.query(
      `select device_id, agent_version, request_id, records::int, accepted::int,
              duplicates::int, rejected::int, status
       from app.ingest_batch where id = $1`,
      [result.batchId],
    );
    expect(rows[0]).toEqual({
      device_id: 'dev_store_test',
      agent_version: '0.1.0',
      request_id: 'req-batch-row-test',
      records: 3,
      accepted: 2,
      duplicates: 1,
      rejected: 0,
      status: 'ok',
    });
    const tagged = await pool.query<{ n: number }>(
      'select count(*)::int as n from app.event where batch_id = $1',
      [result.batchId],
    );
    expect(tagged.rows[0]?.n).toBe(2);
  });

  it('writes rejection rows, and a batch row even when every record was rejected', async () => {
    const sha = createHash('sha256').update('not base64!').digest();
    const result = await store.store('dev_store_test', [], {
      rejections: [
        { index: 0, reason: 'not_base64', msgId: null, payloadSha256: sha },
        { index: 1, reason: 'out_of_window', msgId: randomUUID(), payloadSha256: sha },
      ],
    });
    expect(result).toMatchObject({ inserted: 0, duplicates: 0 });
    const batch = await pool.query<{ status: string; rejected: number }>(
      'select status, rejected::int from app.ingest_batch where id = $1',
      [result.batchId],
    );
    expect(batch.rows[0]).toEqual({ status: 'rejected', rejected: 2 });
    const { rows } = await pool.query<{ record_index: number; reason: string; sha: Buffer }>(
      `select record_index::int, reason, payload_sha256 as sha from app.ingest_rejection
       where batch_id = $1 order by record_index`,
      [result.batchId],
    );
    expect(rows.map((r) => [r.record_index, r.reason])).toEqual([
      [0, 'not_base64'],
      [1, 'out_of_window'],
    ]);
    expect(rows[0]?.sha.equals(sha)).toBe(true);
  });

  it('reports ready when the database answers', async () => {
    expect(await store.ready()).toBe(true);
  });

  it('turns an unreachable database into StoreUnavailableError and not-ready', async () => {
    const dead = new pg.Pool({
      connectionString: 'postgres://nobody:nothing@127.0.0.1:1/none',
      connectionTimeoutMillis: 500,
    });
    const down = new PostgresEventStore(dead);
    try {
      await expect(down.store('dev_store_test', [message()])).rejects.toBeInstanceOf(
        StoreUnavailableError,
      );
      expect(await down.ready()).toBe(false);
    } finally {
      await dead.end();
    }
  });

  it('survives Postgres killing an idle connection: logs a warning, keeps serving', async () => {
    const warnings: string[] = [];
    const watched = createPool(url!, { warn: (_obj, msg) => warnings.push(msg) });
    const killer = new pg.Pool({ connectionString: url, max: 1 });
    try {
      // Leave one connection idle in the pool, then terminate its backend, as
      // a Postgres restart or idle timeout would. With no 'error' listener on
      // the pool, Node would treat the resulting error as unhandled and the
      // test process would crash here.
      const client = await watched.connect();
      const { rows } = await client.query<{ pid: number }>('select pg_backend_pid() as pid');
      client.release();
      await killer.query('select pg_terminate_backend($1)', [rows[0]?.pid]);
      await expect.poll(() => warnings.length, { timeout: 5_000 }).toBe(1);
      expect(warnings[0]).toMatch(/idle Postgres connection closed/);
      const after = new PostgresEventStore(watched);
      expect(await after.store('dev_store_test', [message()])).toMatchObject({
        inserted: 1,
        duplicates: 0,
      });
    } finally {
      await killer.end();
      await watched.end();
    }
  });

  it.runIf(ownerUrl)(
    'recreates a cached month whose partition was dropped, instead of failing until restart',
    async () => {
      const owner = new pg.Pool({ connectionString: ownerUrl, max: 1 });
      const year = 2200 + Math.floor(Math.random() * 700);
      try {
        await store.store('dev_store_test', [message(`${year}-06-10T00:00:00Z`)]);
        // As the retention job would. The store still has June cached.
        await owner.query(`drop table app.event_${year}_06`);
        expect(
          await store.store('dev_store_test', [message(`${year}-06-11T00:00:00Z`)]),
        ).toMatchObject({
          inserted: 1,
          duplicates: 0,
        });
      } finally {
        await owner.query(`drop table if exists app.event_${year}_06`);
        await owner.end();
      }
    },
  );

  // The ticket's exactly-once proof: random batches, duplicated and dropped
  // records, replayed in random order from concurrent submitters. Whatever
  // happens, the stored set equals the set of distinct msg_ids sent, and the
  // inserted counts add up to it.
  it('stores every distinct msg_id exactly once under replays, reorders and concurrency', async () => {
    const runs = Number(process.env['INGEST_PROPERTY_RUNS'] ?? 1000);
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 12 }),
        fc.array(fc.array(fc.nat(), { maxLength: 15 }), { minLength: 1, maxLength: 6 }),
        fc.integer({ min: 1, max: 4 }),
        async (distinct, picks, submitters) => {
          const pool_ = Array.from({ length: distinct }, () => message());
          // Each batch picks messages by index, so a message can repeat in a
          // batch, appear in several batches or in none.
          const batches = picks.map((p) => p.map((i) => pool_[i % distinct]!));
          const sent = new Set(batches.flat().map((m) => m.msg_id));
          const lanes = Array.from({ length: submitters }, (_, lane) =>
            batches.filter((_b, i) => i % submitters === lane),
          );
          const results = await Promise.all(
            lanes.map(async (lane) => {
              let inserted = 0;
              for (const b of lane)
                inserted += (await store.store('dev_property_test', b)).inserted;
              return inserted;
            }),
          );
          const ids = pool_.map((m) => m.msg_id);
          const after = await stored(ids);
          const expected = [...sent].sort();
          expect(after.msgs).toEqual(expected);
          expect(after.events).toEqual(expected);
          expect(results.reduce((a, b) => a + b, 0)).toBe(sent.size);
        },
      ),
      { numRuns: runs },
    );
  }, 120_000);
});
