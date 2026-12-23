import { createHash, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { applyRetention, retentionCutoff } from './retention.js';

/**
 * The retention job end to end, as the service user it runs as. Builds one
 * month of detail far enough back to be dropped (a random month, so reruns do
 * not collide), runs a dry run and a live run, and checks that only that
 * month went. Acceptance criterion 7 of BE-1.
 */
const url = process.env['APP_DATABASE_URL'];
// Only the ingest service may write events, so it seeds them.
const ingestUrl = process.env['INGEST_DATABASE_URL'];

const now = new Date();
const cutoff = retentionCutoff(now);
const year = 1990 + Math.floor(Math.random() * 30);
const month = String(1 + Math.floor(Math.random() * 12)).padStart(2, '0');
const start = `${String(year)}-${month}-01`;
const suffix = `${String(year)}_${month}`;
const ours = [`event_${suffix}`, `ingest_rejection_${suffix}`, `ingest_batch_${suffix}`];
const thisMonth = `event_${now.toISOString().slice(0, 7).replace('-', '_')}`;
const DEVICE = 'dev_retention_job_test';

describe.runIf(url && ingestUrl)('applyRetention', () => {
  const pool = new pg.Pool({ connectionString: url });
  const ingest = new pg.Pool({ connectionString: ingestUrl });
  const oldClaim = randomUUID();
  const recentClaim = randomUUID();

  beforeAll(async () => {
    await pool.query('select app.ensure_event_partitions($1, 1)', [start]);
    await pool.query('select app.ensure_ingest_log_partitions($1, 1)', [start]);
    await pool.query('select app.ensure_event_partitions($1, 1)', [now]);
    const at = `${start} 12:00:00+00`;
    for (const id of [randomUUID(), randomUUID()]) {
      await ingest.query(
        `insert into app.event (msg_id, occurred_at, received_at, device_id, harness, event_type, payload)
         values ($1, $2, $2, $3, 'claude_code', 'session_start', '{}')`,
        [id, at, DEVICE],
      );
    }
    const client = await pool.connect();
    try {
      await client.query('begin');
      const { rows } = await client.query<{ id: string }>(
        `insert into app.ingest_batch (device_id, received_at, records, accepted, duplicates, rejected)
         values ($1, $2, 1, 0, 0, 1) returning id`,
        [DEVICE, at],
      );
      await client.query(
        `insert into app.ingest_rejection
           (batch_id, received_at, device_id, record_index, reason, payload_sha256)
         values ($1, $2, $3, 0, 'not_json', $4)`,
        [rows[0]?.id, at, DEVICE, createHash('sha256').update(start).digest()],
      );
      await client.query('commit');
    } finally {
      client.release();
    }
    await pool.query(
      'insert into app.ingest_msg (msg_id, received_at) values ($1, $2), ($3, now())',
      [oldClaim, at, recentClaim],
    );
  });

  afterAll(async () => {
    await pool.query('delete from app.ingest_msg where msg_id = $1', [recentClaim]);
    await Promise.all([pool.end(), ingest.end()]);
  });

  const exists = async (name: string) =>
    (
      await pool.query<{ found: boolean }>('select to_regclass($1) is not null as found', [
        `app.${name}`,
      ])
    ).rows[0]?.found;
  const claimed = async (id: string) =>
    (await pool.query('select 1 from app.ingest_msg where msg_id = $1', [id])).rowCount === 1;
  const lastRun = async () =>
    (
      await pool.query<{
        dry_run: boolean;
        cutoff: Date;
        partitions_dropped: string[];
        rows_purged: string;
      }>(
        'select dry_run, cutoff, partitions_dropped, rows_purged from app.retention_run order by id desc limit 1',
      )
    ).rows[0];

  it('lists what it would drop on a dry run, drops nothing, and records the run', async () => {
    const lines: string[] = [];
    const purged = await applyRetention(pool, now, { dryRun: true, log: (l) => lines.push(l) });

    const run = await lastRun();
    expect(run?.dry_run).toBe(true);
    // Rejection month before its batch month, as the foreign key needs.
    const listed = run?.partitions_dropped.filter((p) => ours.includes(p));
    expect(listed).toEqual(ours);
    // 2 events, 1 rejection, 1 batch, 1 claim, plus anything older already there.
    expect(purged).toBeGreaterThanOrEqual(5);
    expect(Number(run?.rows_purged)).toBe(purged);
    expect(lines.join('\n')).toContain(`event_${suffix}  2 rows`);
    for (const name of ours) expect(await exists(name)).toBe(true);
    expect(await claimed(oldClaim)).toBe(true);
  });

  it('drops only partitions older than the cutoff and the claims a month before it', async () => {
    await applyRetention(pool, now);

    for (const name of ours) expect(await exists(name)).toBe(false);
    expect(await exists(thisMonth)).toBe(true);
    expect(await claimed(oldClaim)).toBe(false);
    expect(await claimed(recentClaim)).toBe(true);
    const run = await lastRun();
    expect(run?.dry_run).toBe(false);
    expect(run?.cutoff.toISOString().slice(0, 10)).toBe(cutoff);
    expect(run?.partitions_dropped).toEqual(expect.arrayContaining(ours));
  });

  it('is safe to re-run', async () => {
    await applyRetention(pool, now);
    expect((await lastRun())?.partitions_dropped.filter((p) => ours.includes(p))).toEqual([]);
  });

  // The cutoff is a UTC month start. Cast under the session time zone, the
  // audit row would be off by that zone's offset.
  it('records the cutoff as UTC midnight whatever the session time zone', async () => {
    const pacific = new pg.Pool({
      connectionString: url,
      options: '-c TimeZone=America/Los_Angeles',
    });
    try {
      await applyRetention(pacific, now, { dryRun: true });
    } finally {
      await pacific.end();
    }
    expect((await lastRun())?.cutoff.toISOString()).toBe(`${cutoff}T00:00:00.000Z`);
  });

  it('never lists a partition of anything but the three detail tables', async () => {
    const { rows } = await pool.query<{ parent: string }>(
      'select distinct parent from app.retention_candidates($1)',
      [cutoff],
    );
    for (const { parent } of rows) {
      expect(['event', 'ingest_batch', 'ingest_rejection']).toContain(parent);
    }
  });
});

describe.runIf(url)('retention functions refuse', () => {
  const pool = new pg.Pool({ connectionString: url });
  afterAll(() => pool.end());
  const cutoff = retentionCutoff(new Date());

  it('a cutoff inside the 13-month window', async () => {
    const inside = new Date().toISOString().slice(0, 8) + '01';
    await expect(
      pool.query('select * from app.retention_candidates($1)', [inside]),
    ).rejects.toThrow(/inside the 13-month detail window/);
    await expect(pool.query('select app.prune_ingest_msg($1, false)', [inside])).rejects.toThrow(
      /inside the 13-month detail window/,
    );
  });

  it('a cutoff that is not the first of a month', async () => {
    await expect(
      pool.query('select * from app.retention_candidates($1)', ['2020-01-15']),
    ).rejects.toThrow(/first of a month/);
  });

  it('a partition inside the window, or a table that is not detail', async () => {
    for (const name of [
      `event_${new Date().toISOString().slice(0, 7).replace('-', '_')}`,
      'retention_run',
    ]) {
      await expect(
        pool.query('select app.drop_retention_partition($1, $2)', [name, cutoff]),
      ).rejects.toThrow(/is not a detail partition older than/);
    }
  });

  it('a batch month while its rejection month is still there', async () => {
    const start = `${String(1960 + Math.floor(Math.random() * 25))}-0${String(1 + Math.floor(Math.random() * 9))}-01`;
    const suffix = start.slice(0, 7).replace('-', '_');
    await pool.query('select app.ensure_ingest_log_partitions($1, 1)', [start]);
    try {
      await expect(
        pool.query('select app.drop_retention_partition($1, $2)', [
          `ingest_batch_${suffix}`,
          cutoff,
        ]),
      ).rejects.toThrow(`Drop app.ingest_rejection_${suffix} before`);
    } finally {
      await pool.query('select app.drop_retention_partition($1, $2)', [
        `ingest_rejection_${suffix}`,
        cutoff,
      ]);
      await pool.query('select app.drop_retention_partition($1, $2)', [
        `ingest_batch_${suffix}`,
        cutoff,
      ]);
    }
  });

  it('dropping anything directly: the service user does not own the partitions', async () => {
    await expect(pool.query('drop table app.retention_run')).rejects.toThrow(/must be owner/);
  });
});
