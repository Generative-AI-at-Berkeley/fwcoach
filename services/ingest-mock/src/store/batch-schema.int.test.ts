import { createHash } from 'node:crypto';

import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

// Runs as the service user against a migrated database (CI's db job).
// ingest_rejection and retention_run are append-only, so these tests only
// add rows, with a device ID no other test uses.
const url = process.env['APP_DATABASE_URL'];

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

  async function insertBatch(c: Counts): Promise<{ id: string; status: string }> {
    const { rows } = await pool.query<{ id: string; status: string }>(
      `insert into app.ingest_batch (device_id, records, accepted, duplicates, rejected)
       values ($1, $2, $3, $4, $5) returning id, status`,
      [DEVICE, c.records, c.accepted, c.duplicates, c.rejected],
    );
    const row = rows[0];
    if (row === undefined) throw new Error('insert returned no row');
    return row;
  }

  async function insertRejection(batchId: string, reason: string, hash = sha256('payload')) {
    await pool.query(
      `insert into app.ingest_rejection (batch_id, device_id, record_index, reason, payload_sha256)
       values ($1, $2, 0, $3, $4)`,
      [batchId, DEVICE, reason, hash],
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
    it.each(['invalid_schema', 'not_base64', 'not_json', 'too_large'])(
      'accepts reason %s',
      async (reason) => {
        const batch = await insertBatch({ records: 1, accepted: 0, duplicates: 0, rejected: 1 });
        await expect(insertRejection(batch.id, reason)).resolves.toBeUndefined();
      },
    );

    it('refuses an unknown reason', async () => {
      const batch = await insertBatch({ records: 1, accepted: 0, duplicates: 0, rejected: 1 });
      await expect(insertRejection(batch.id, 'bad_vibes')).rejects.toThrow(
        /ingest_rejection_reason/,
      );
    });

    it('stores only a 32-byte hash of the payload, never the payload', async () => {
      const batch = await insertBatch({ records: 1, accepted: 0, duplicates: 0, rejected: 1 });
      await expect(
        insertRejection(batch.id, 'invalid_schema', Buffer.from('{"msg":"raw payload"}')),
      ).rejects.toThrow(/ingest_rejection_sha256_length/);
    });

    it('refuses a rejection for a batch that does not exist', async () => {
      await expect(
        insertRejection('00000000-0000-4000-8000-00000000dead', 'invalid_schema'),
      ).rejects.toThrow(/foreign key/);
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
