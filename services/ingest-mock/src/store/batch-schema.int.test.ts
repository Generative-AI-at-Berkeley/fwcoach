import { createHash } from 'node:crypto';

import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

// Runs as the service user against a migrated database (CI's db job).
// ingest_rejection and retention_run are append-only, so these tests only
// add rows, with a device ID no other test uses.
const url = process.env['INGEST_DATABASE_URL'];

const DEVICE = 'dev_batch_schema_test';
const sha256 = (value: string) => createHash('sha256').update(value).digest();

interface Counts {
  records: number;
  accepted: number;
  duplicates: number;
  rejected: number;
}

describe.runIf(url)('batch and audit schema', () => {
  const pool = new pg.Pool({ connectionString: url });
  afterAll(() => pool.end());

  interface Batch {
    id: string;
    status: string;
    // Text, not Date: a JS Date drops the microseconds, and the foreign key
    // compares received_at exactly.
    received_at: string;
  }

  async function insertBatch(c: Counts): Promise<Batch> {
    const { rows } = await pool.query<Batch>(
      `insert into app.ingest_batch (device_id, records, accepted, duplicates, rejected)
       values ($1, $2, $3, $4, $5) returning id, status, received_at::text`,
      [DEVICE, c.records, c.accepted, c.duplicates, c.rejected],
    );
    const row = rows[0];
    if (row === undefined) throw new Error('insert returned no row');
    return row;
  }

  // A rejection carries its batch's received_at: the foreign key is on
  // (batch_id, received_at), which keeps both in the same monthly partition.
  async function insertRejection(
    batch: Pick<Batch, 'id' | 'received_at'>,
    reason: string,
    hash = sha256('payload'),
  ) {
    await pool.query(
      `insert into app.ingest_rejection
         (batch_id, received_at, device_id, record_index, reason, payload_sha256)
       values ($1, $2, $3, 0, $4, $5)`,
      [batch.id, batch.received_at, DEVICE, reason, hash],
    );
  }

  describe('ingest_batch', () => {
    it.each([
      [{ records: 3, accepted: 3, duplicates: 0, rejected: 0 }, 'ok'],
      [{ records: 3, accepted: 0, duplicates: 3, rejected: 0 }, 'ok'],
      [{ records: 3, accepted: 1, duplicates: 1, rejected: 1 }, 'partial'],
      [{ records: 2, accepted: 0, duplicates: 0, rejected: 2 }, 'rejected'],
    ])('derives status from the counts: %o is %s', async (counts, status) => {
      expect((await insertBatch(counts)).status).toBe(status);
    });

    it('refuses counts that do not add up to the records received', async () => {
      await expect(
        insertBatch({ records: 5, accepted: 3, duplicates: 0, rejected: 0 }),
      ).rejects.toThrow(/ingest_batch_counts_add_up/);
    });

    it('refuses a negative count', async () => {
      await expect(
        insertBatch({ records: 0, accepted: 1, duplicates: -1, rejected: 0 }),
      ).rejects.toThrow(/ingest_batch_counts_nonnegative/);
    });
  });

  describe('ingest_rejection', () => {
    it.each(['invalid_schema', 'not_base64', 'not_json', 'too_large', 'out_of_window'])(
      'accepts reason %s',
      async (reason) => {
        const batch = await insertBatch({ records: 1, accepted: 0, duplicates: 0, rejected: 1 });
        await expect(insertRejection(batch, reason)).resolves.toBeUndefined();
      },
    );

    it('refuses an unknown reason', async () => {
      const batch = await insertBatch({ records: 1, accepted: 0, duplicates: 0, rejected: 1 });
      await expect(insertRejection(batch, 'bad_vibes')).rejects.toThrow(/ingest_rejection_reason/);
    });

    it('stores only a 32-byte hash of the payload, never the payload', async () => {
      const batch = await insertBatch({ records: 1, accepted: 0, duplicates: 0, rejected: 1 });
      await expect(
        insertRejection(batch, 'invalid_schema', Buffer.from('{"msg":"raw payload"}')),
      ).rejects.toThrow(/ingest_rejection_sha256_length/);
    });

    it('refuses a rejection for a batch that does not exist', async () => {
      await expect(
        insertRejection(
          { id: '00000000-0000-4000-8000-00000000dead', received_at: '2026-12-01 00:00:00+00' },
          'invalid_schema',
        ),
      ).rejects.toThrow(/ingest_rejection_batch/);
    });

    it('accepts rejections written before their batch row in the same transaction', async () => {
      // The store's order: rejections as it finds them, the batch row last
      // once the counts are known. The foreign key is checked at commit.
      const client = await pool.connect();
      try {
        await client.query('begin');
        const { rows } = await client.query<{ id: string }>('select gen_random_uuid() as id');
        const batch = rows[0];
        if (batch === undefined) throw new Error('no row');
        await client.query(
          `insert into app.ingest_rejection (batch_id, device_id, record_index, reason, payload_sha256)
           values ($1, $2, 0, 'not_json', $3)`,
          [batch.id, DEVICE, sha256('early')],
        );
        await client.query(
          `insert into app.ingest_batch (id, device_id, records, accepted, duplicates, rejected)
           values ($1, $2, 1, 0, 0, 1)`,
          [batch.id, DEVICE],
        );
        await expect(client.query('commit')).resolves.toBeDefined();
      } finally {
        client.release();
      }
    });

    it('fails at commit when the batch row never arrives', async () => {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query(
          `insert into app.ingest_rejection (batch_id, device_id, record_index, reason, payload_sha256)
           values (gen_random_uuid(), $1, 0, 'not_json', $2)`,
          [DEVICE, sha256('orphan')],
        );
        await expect(client.query('commit')).rejects.toThrow(/ingest_rejection_batch/);
      } finally {
        client.release();
      }
    });

    it('stores a rejection in the same monthly partition as its batch', async () => {
      const batch = await insertBatch({ records: 1, accepted: 0, duplicates: 0, rejected: 1 });
      await insertRejection(batch, 'too_large', sha256('same-month'));
      const { rows } = await pool.query<{ batch_part: string; rejection_part: string }>(
        `select b.tableoid::regclass::text as batch_part, r.tableoid::regclass::text as rejection_part
         from app.ingest_rejection r
         join app.ingest_batch b on b.id = r.batch_id and b.received_at = r.received_at
         where r.payload_sha256 = $1`,
        [sha256('same-month')],
      );
      const month = rows[0]?.batch_part.slice(-7);
      expect(rows[0]?.rejection_part).toBe(`app.ingest_rejection_${month}`);
    });

    it('cannot be updated or deleted by the service', async () => {
      await expect(
        pool.query("update app.ingest_rejection set reason = 'too_large' where device_id = $1", [
          DEVICE,
        ]),
      ).rejects.toThrow(/permission denied/);
      await expect(
        pool.query('delete from app.ingest_rejection where device_id = $1', [DEVICE]),
      ).rejects.toThrow(/permission denied/);
    });
  });

  describe('ensure_ingest_log_partitions', () => {
    it('creates batch and rejection partitions together, once', async () => {
      await pool.query("select app.ensure_ingest_log_partitions('2099-01-01', 2)");
      const { rows } = await pool.query<{ created: number }>(
        "select app.ensure_ingest_log_partitions('2099-01-01', 2) as created",
      );
      expect(rows[0]?.created).toBe(0);
      const parts = await pool.query<{ name: string }>(
        `select relname as name from pg_class
         where relname ~ '^ingest_(batch|rejection)_2099_0[12]$' order by relname`,
      );
      expect(parts.rows.map((r) => r.name)).toEqual([
        'ingest_batch_2099_01',
        'ingest_batch_2099_02',
        'ingest_rejection_2099_01',
        'ingest_rejection_2099_02',
      ]);
    });

    it('lets two concurrent callers create the same missing month without either failing', async () => {
      const year = 2200 + Math.floor(Math.random() * 700);
      const month = `${year}-${String(1 + Math.floor(Math.random() * 12)).padStart(2, '0')}-01`;
      const first = await pool.connect();
      const second = await pool.connect();
      try {
        await first.query('begin');
        const created = await first.query<{ n: number }>(
          'select app.ensure_ingest_log_partitions($1) as n',
          [month],
        );
        // Without the lock the second caller would also try to create both
        // partitions and fail once the first commits.
        const racing = second.query<{ n: number }>(
          'select app.ensure_ingest_log_partitions($1) as n',
          [month],
        );
        await new Promise((resolve) => setTimeout(resolve, 200));
        await first.query('commit');
        expect(created.rows[0]?.n).toBe(2);
        expect((await racing).rows[0]?.n).toBe(0);
      } finally {
        first.release();
        second.release();
      }
    });

    it('does not take the lock when the partitions already exist', async () => {
      await pool.query("select app.ensure_ingest_log_partitions('2099-01-01', 1)");
      const holder = await pool.connect();
      const caller = await pool.connect();
      try {
        await holder.query('begin');
        await holder.query("select pg_advisory_xact_lock(hashtext('app.ingest_batch_2099_01'))");
        await holder.query(
          "select pg_advisory_xact_lock(hashtext('app.ingest_rejection_2099_01'))",
        );
        // Without the check before the lock this would wait and time out.
        await caller.query("set statement_timeout = '1s'");
        const { rows } = await caller.query<{ n: number }>(
          "select app.ensure_ingest_log_partitions('2099-01-01', 1) as n",
        );
        expect(rows[0]?.n).toBe(0);
      } finally {
        await holder.query('rollback');
        await caller.query('reset statement_timeout');
        holder.release();
        caller.release();
      }
    });

    it('refuses an unreasonable number of months', async () => {
      await expect(
        pool.query("select app.ensure_ingest_log_partitions('2099-01-01', 25)"),
      ).rejects.toThrow(/between 1 and 24/);
    });
  });

  describe('retention_run', () => {
    it('records a dry run with the partitions it would drop', async () => {
      const { rows } = await pool.query<{ partitions_dropped: string[]; rows_purged: string }>(
        `insert into app.retention_run (dry_run, cutoff, partitions_dropped)
         values (true, '2025-11-01T00:00:00Z', array['app.event_2025_10'])
         returning partitions_dropped, rows_purged`,
      );
      expect(rows[0]).toEqual({ partitions_dropped: ['app.event_2025_10'], rows_purged: '0' });
    });

    it('cannot be updated or deleted by the service', async () => {
      await expect(pool.query('update app.retention_run set dry_run = false')).rejects.toThrow(
        /permission denied/,
      );
      await expect(pool.query('delete from app.retention_run')).rejects.toThrow(
        /permission denied/,
      );
    });
  });
});
