import type { DeliveryMessage } from '@fwcoach/contracts';
import type pg from 'pg';

import { StoreKind, StoreUnavailableError, type EventStore, type StoreResult } from './types.js';

// The msg_id claim is the whole exactly-once guarantee. Two uploads carrying
// the same msg_id race on ingest_msg's primary key: the second waits for the
// first to commit, then its `do nothing` returns no row, so it inserts no
// event. If the first rolls back, the second gets the claim instead.
//
// IDs are claimed in sorted order, so concurrent uploads that share msg_ids
// take their row locks in the same order. Unsorted, upload A could hold id 1
// and wait on id 2 while B holds 2 and waits on 1, and Postgres would abort
// one as a deadlock. The property test found exactly that.
const CLAIM = `
  insert into app.ingest_msg (msg_id)
  select id from unnest($1::uuid[]) as ids (id) order by id
  on conflict (msg_id) do nothing
  returning msg_id`;

const INSERT_EVENTS = `
  insert into app.event
    (msg_id, occurred_at, device_id, harness, event_type, session_id, payload)
  select m, o, $1, h, t, s, p
  from unnest($2::uuid[], $3::timestamptz[], $4::text[], $5::text[], $6::text[], $7::jsonb[])
    as rows (m, o, h, t, s, p)`;

/**
 * Stores events in `app.event`, exactly once per msg_id, claiming each in
 * `app.ingest_msg` first (docs/data-model.md says why the key lives there).
 * TODO(BE-1): write the ingest_batch and ingest_rejection rows once those
 * tables are on main, and the engineer from the device credential.
 */
export class PostgresEventStore implements EventStore {
  readonly kind = StoreKind.Postgres;
  // Months whose event partition is known to exist, so the common upload
  // makes no partition call at all.
  private readonly months = new Set<string>();

  constructor(private readonly pool: pg.Pool) {}

  async store(deviceId: string, messages: readonly DeliveryMessage[]): Promise<StoreResult> {
    if (messages.length === 0) return { inserted: 0, duplicates: 0 };
    try {
      return await this.write(deviceId, messages);
    } catch (err) {
      // 23514 here means a cached month's partition is gone: retention
      // dropped it, or a test did. Forget those months and try once more,
      // which recreates the partition. A second failure is real.
      if (!isMissingPartition(err)) throw err;
      for (const month of monthsOf(messages)) this.months.delete(month);
      return await this.write(deviceId, messages);
    }
  }

  private async write(
    deviceId: string,
    messages: readonly DeliveryMessage[],
  ): Promise<StoreResult> {
    try {
      await this.ensurePartitions(messages);
      const client = await this.pool.connect();
      try {
        await client.query('begin');
        // Distinct and sorted the same way Postgres sorts uuids (lowercase
        // hex), so the claim order is fixed for every upload.
        const distinct = [...new Set(messages.map((m) => m.msg_id.toLowerCase()))].sort();
        const claimed = await client.query<{ msg_id: string }>(CLAIM, [distinct]);
        const ids = new Set(claimed.rows.map((r) => r.msg_id));
        // First copy of each claimed msg_id. A repeat inside the batch is a
        // duplicate, like a repeat across batches.
        const rows = messages.filter((m) => ids.delete(m.msg_id.toLowerCase()));
        if (rows.length > 0) {
          await client.query(INSERT_EVENTS, [
            deviceId,
            rows.map((m) => m.msg_id),
            rows.map((m) => m.payload.occurred_at),
            rows.map((m) => m.payload.source.ide),
            rows.map((m) => m.payload.event_type),
            rows.map((m) => m.payload.session.session_id),
            rows.map((m) => JSON.stringify(m.payload)),
          ]);
        }
        await client.query('commit');
        return { inserted: rows.length, duplicates: messages.length - rows.length };
      } catch (err) {
        await client.query('rollback').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    } catch (err) {
      throw isUnavailable(err) ? new StoreUnavailableError({ cause: err }) : err;
    }
  }

  async ready(): Promise<boolean> {
    try {
      await this.pool.query('select 1');
      return true;
    } catch {
      return false;
    }
  }

  // Outside the upload's transaction: each call is its own short transaction,
  // so ensure_event_partitions' advisory lock (held "until the caller's
  // transaction ends") is released at once, not held while a batch is written.
  // The app rejects occurred_at outside its window first, so a batch cannot
  // ask for more than about 14 months.
  private async ensurePartitions(messages: readonly DeliveryMessage[]): Promise<void> {
    const missing = monthsOf(messages).filter((m) => !this.months.has(m));
    for (const month of missing) {
      await this.pool.query('select app.ensure_event_partitions($1::date)', [`${month}-01`]);
      this.months.add(month);
    }
  }
}

// SQLSTATE classes and socket errors that mean "try again later", not "this
// batch is bad". 08: connection exceptions. 57P01-03: server shutting down or
// starting. 53300: too many connections. 40001 and 40P01: serialization
// failure and deadlock, which roll the whole upload back, so a retry is safe.
const UNAVAILABLE_CODES = new Set([
  '40001',
  '40P01',
  '57P01',
  '57P02',
  '57P03',
  '53300',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

// UTC month (YYYY-MM): occurred_at may carry an offset, and partitions are UTC.
function monthsOf(messages: readonly DeliveryMessage[]): string[] {
  return [
    ...new Set(messages.map((m) => new Date(m.payload.occurred_at).toISOString().slice(0, 7))),
  ];
}

// Postgres reports a row with no partition to go to as a check violation.
function isMissingPartition(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err as { code?: unknown }).code === '23514' &&
    /no partition of relation/.test(err.message)
  );
}

function isUnavailable(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && (code.startsWith('08') || UNAVAILABLE_CODES.has(code))) {
    return true;
  }
  // pg-pool's own messages when it cannot hand out a connection.
  return /timeout exceeded when trying to connect|Connection terminated/i.test(err.message);
}
