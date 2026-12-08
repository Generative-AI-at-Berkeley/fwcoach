import { createHash } from 'node:crypto';

import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

// The retention steps for one month of ingest_batch and ingest_rejection, run
// as the table owner, which is who the retention job will run as. The order
// is documented in docs/data-model.md; these tests pin it down because a plain
// drop of a batch partition fails once the rejection foreign key exists.
// Uses a random far-future month and drops it again, so runs do not collide.
const ownerUrl = process.env['DATABASE_URL'];

const sha256 = (value: string) => createHash('sha256').update(value).digest();

function randomMonth(): { start: string; suffix: string } {
  const year = 2200 + Math.floor(Math.random() * 700);
  const month = String(1 + Math.floor(Math.random() * 12)).padStart(2, '0');
  return { start: `${year}-${month}-01`, suffix: `${year}_${month}` };
}

describe.runIf(ownerUrl)('ingest log retention sequence', () => {
  const pool = new pg.Pool({ connectionString: ownerUrl });
  afterAll(() => pool.end());

  async function monthWithOneRejection(start: string): Promise<void> {
    await pool.query('select app.ensure_ingest_log_partitions($1, 1)', [start]);
    const receivedAt = `${start} 12:00:00+00`;
    const { rows } = await pool.query<{ id: string }>(
      `insert into app.ingest_batch (device_id, received_at, records, accepted, duplicates, rejected)
       values ('dev_retention_test', $1, 1, 0, 0, 1) returning id`,
      [receivedAt],
    );
    await pool.query(
      `insert into app.ingest_rejection
         (batch_id, received_at, device_id, record_index, reason, payload_sha256)
       values ($1, $2, 'dev_retention_test', 0, 'not_json', $3)`,
      [rows[0]?.id, receivedAt, sha256(start)],
    );
  }

  async function exists(name: string): Promise<boolean> {
    const { rows } = await pool.query<{ found: boolean }>(
      'select to_regclass($1) is not null as found',
      [`app.${name}`],
    );
    return rows[0]?.found ?? false;
  }

  async function foreignKeyOnParent(): Promise<boolean> {
    const { rowCount } = await pool.query(
      `select 1 from pg_constraint
       where conname = 'ingest_rejection_batch' and conrelid = 'app.ingest_rejection'::regclass`,
    );
    return rowCount === 1;
  }

  it('drops the rejection month, then detaches and drops the batch month', async () => {
    const { start, suffix } = randomMonth();
    await monthWithOneRejection(start);

    await pool.query(`drop table app.ingest_rejection_${suffix}`);
    await pool.query(`alter table app.ingest_batch detach partition app.ingest_batch_${suffix}`);
    await pool.query(`drop table app.ingest_batch_${suffix}`);

    expect(await exists(`ingest_rejection_${suffix}`)).toBe(false);
    expect(await exists(`ingest_batch_${suffix}`)).toBe(false);
    expect(await foreignKeyOnParent()).toBe(true);
  });

  it('cannot drop a batch month directly, even after its rejections are gone', async () => {
    const { start, suffix } = randomMonth();
    await monthWithOneRejection(start);
    await pool.query(`drop table app.ingest_rejection_${suffix}`);
    try {
      await expect(pool.query(`drop table app.ingest_batch_${suffix}`)).rejects.toThrow(
        /other objects depend on it/,
      );
    } finally {
      await pool.query(`alter table app.ingest_batch detach partition app.ingest_batch_${suffix}`);
      await pool.query(`drop table app.ingest_batch_${suffix}`);
    }
  });

  it('refuses to detach a batch month while rejections still point at it', async () => {
    const { start, suffix } = randomMonth();
    await monthWithOneRejection(start);
    try {
      await expect(
        pool.query(`alter table app.ingest_batch detach partition app.ingest_batch_${suffix}`),
      ).rejects.toThrow(/violates foreign key constraint/);
    } finally {
      await pool.query(`drop table app.ingest_rejection_${suffix}`);
      await pool.query(`alter table app.ingest_batch detach partition app.ingest_batch_${suffix}`);
      await pool.query(`drop table app.ingest_batch_${suffix}`);
    }
  });
});
