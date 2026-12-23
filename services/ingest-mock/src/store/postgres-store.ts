import { randomUUID } from 'node:crypto';

import type { DeliveryMessage } from '@fwcoach/contracts';
import type pg from 'pg';

import {
  StoreKind,
  StoreUnavailableError,
  type EventStore,
  type Rejection,
  type StoreResult,
  type UploadInfo,
} from './types.js';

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

// The rows travel as one JSON array, not one array parameter per column.
// pg escapes every element of a text array in JavaScript, which for 500 JSON
// payloads cost more than the rest of the insert's client side together
// (BE-1 AC8, #142). JSON.stringify does the same job natively.
const INSERT_EVENTS = `
  insert into app.event
    (msg_id, occurred_at, device_id, engineer_id, batch_id, harness, event_type, session_id, payload)
  select m, o, $1, $4, $2, h, t, s, p
  from json_to_recordset($3::json)
    as rows (m uuid, o timestamptz, h text, t text, s text, p jsonb)`;

// received_at defaults to now() in both tables, which is fixed for the
// transaction, so every rejection lands in its batch's month partition and
// matches the (batch_id, received_at) foreign key. That key is checked at
// commit, which is why the batch row can be written last, once its counts
// are known.
const INSERT_REJECTIONS = `
  insert into app.ingest_rejection
    (batch_id, device_id, record_index, msg_id, reason, payload_sha256)
  select $1, $2, i, m, r, h
  from unnest($3::bigint[], $4::uuid[], $5::text[], $6::bytea[]) as rows (i, m, r, h)`;

const INSERT_BATCH = `
  insert into app.ingest_batch
    (id, device_id, agent_version, request_id, records, accepted, duplicates, rejected)
  values ($1, $2, $3, $4, $5, $6, $7, $8)`;

/**
 * Stores one upload in one transaction: its events in `app.event`, exactly
 * once per msg_id, claiming each in `app.ingest_msg` first (docs/data-model.md
 * says why the key lives there); one `app.ingest_rejection` row per record the
 * app turned away; and one `app.ingest_batch` row with the counts. Every event
 * carries its batch_id, and the engineer_id of the device that sent it,
 * resolved from the device credential, never read from the payload.
 */
export class PostgresEventStore implements EventStore {
  readonly kind = StoreKind.Postgres;
  // Months whose partitions are known to exist, so the common upload makes
  // no partition call at all. Event months come from occurred_at; ingest log
  // months (ingest_batch, ingest_rejection) from the time of upload.
  private readonly months = new Set<string>();
  private readonly logMonths = new Set<string>();

  constructor(private readonly pool: pg.Pool) {}

  async store(
    deviceId: string,
    messages: readonly DeliveryMessage[],
    upload: UploadInfo = { rejections: [] },
  ): Promise<StoreResult> {
    if (messages.length === 0 && upload.rejections.length === 0) {
      return { inserted: 0, duplicates: 0 };
    }
    try {
      return await this.write(deviceId, messages, upload);
    } catch (err) {
      // 23514 here means a cached month's partition is gone: retention
      // dropped it, or a test did. Forget the months and try once more,
      // which recreates the partitions. A second failure is real.
      if (!isMissingPartition(err)) throw err;
      for (const month of monthsOf(messages)) this.months.delete(month);
      this.logMonths.clear();
      return await this.write(deviceId, messages, upload);
    }
  }

  private async write(
    deviceId: string,
    messages: readonly DeliveryMessage[],
    upload: UploadInfo,
  ): Promise<StoreResult> {
    try {
      await this.ensurePartitions(messages);
      await this.ensureLogPartitions();
      const batchId = randomUUID();
      const { rejections } = upload;
      const client = await this.pool.connect();
      try {
        await client.query('begin');
        // Distinct and sorted the same way Postgres sorts uuids (lowercase
        // hex), so the claim order is fixed for every upload.
        const distinct = [...new Set(messages.map((m) => m.msg_id.toLowerCase()))].sort();
        const claimed =
          distinct.length > 0
            ? await client.query<{ msg_id: string }>(CLAIM, [distinct])
            : { rows: [] };
        const ids = new Set(claimed.rows.map((r) => r.msg_id));
        // First copy of each claimed msg_id. A repeat inside the batch is a
        // duplicate, like a repeat across batches.
        const rows = messages.filter((m) => ids.delete(m.msg_id.toLowerCase()));
        if (rows.length > 0) {
          await client.query(INSERT_EVENTS, [
            deviceId,
            batchId,
            JSON.stringify(
              rows.map((m) => ({
                m: m.msg_id,
                o: m.payload.occurred_at,
                h: m.payload.source.ide,
                t: m.payload.event_type,
                s: m.payload.session.session_id,
                p: m.payload,
              })),
            ),
            upload.engineerId ?? null,
          ]);
        }
        if (rejections.length > 0) await insertRejections(client, batchId, deviceId, rejections);
        const duplicates = messages.length - rows.length;
        await client.query(INSERT_BATCH, [
          batchId,
          deviceId,
          upload.agentVersion ?? null,
          upload.requestId ?? null,
          messages.length + rejections.length,
          rows.length,
          duplicates,
          rejections.length,
        ]);
        await client.query('commit');
        return { inserted: rows.length, duplicates, batchId };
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

  // The month of the upload, and the next one, so a batch written just
  // before midnight UTC on the last day still has a partition if the
  // database's clock is a little ahead of ours.
  private async ensureLogPartitions(): Promise<void> {
    const month = new Date().toISOString().slice(0, 7);
    if (this.logMonths.has(month)) return;
    await this.pool.query('select app.ensure_ingest_log_partitions($1::date, 2)', [`${month}-01`]);
    this.logMonths.add(month);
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
// 55P03 and 57014: lock_timeout and statement_timeout, such as behind
// retention's ACCESS EXCLUSIVE lock. Also rolled back, so also safe.
const UNAVAILABLE_CODES = new Set([
  '40001',
  '40P01',
  '55P03',
  '57014',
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

async function insertRejections(
  client: pg.PoolClient,
  batchId: string,
  deviceId: string,
  rejections: readonly Rejection[],
): Promise<void> {
  await client.query(INSERT_REJECTIONS, [
    batchId,
    deviceId,
    rejections.map((r) => r.index),
    rejections.map((r) => r.msgId),
    rejections.map((r) => r.reason),
    rejections.map((r) => r.payloadSha256),
  ]);
}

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

/** Errors that mean "try again later", not "this request is wrong". Shared with the device registry. */
export function isUnavailable(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && (code.startsWith('08') || UNAVAILABLE_CODES.has(code))) {
    return true;
  }
  // pg-pool's own messages when it cannot hand out a connection.
  return /timeout exceeded when trying to connect|Connection terminated/i.test(err.message);
}
