import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

// CI's db job runs these against a freshly migrated database, as the ingest
// service user. They use months far in the future so they never collide with
// real partitions, and they clean up their rows. The service user cannot drop
// the partitions it creates, which is fine: creating them again is a no-op.
// It cannot read or delete events either, so the owner checks and cleans up.
const url = process.env['INGEST_DATABASE_URL'];
const ownerUrl = process.env['DATABASE_URL'];

const MSG = {
  a: '00000000-0000-4000-8000-0000000000a1',
  b: '00000000-0000-4000-8000-0000000000b2',
};

describe.runIf(url && ownerUrl)('ingest schema', () => {
  const pool = new pg.Pool({ connectionString: url });
  const owner = new pg.Pool({ connectionString: ownerUrl, max: 1 });
  afterAll(() => Promise.all([pool.end(), owner.end()]));

  beforeEach(async () => {
    await owner.query('delete from app.event where msg_id = any($1::uuid[])', [Object.values(MSG)]);
    await pool.query('delete from app.ingest_msg where msg_id = any($1::uuid[])', [
      Object.values(MSG),
    ]);
  });

  async function insertEvent(msgId: string, occurredAt: string): Promise<void> {
    await pool.query(
      `insert into app.event (msg_id, occurred_at, device_id, harness, event_type, payload)
       values ($1, $2, 'dev_test', 'cursor', 'sessionStart', '{}')`,
      [msgId, occurredAt],
    );
  }

  async function partitionOf(msgId: string): Promise<string | undefined> {
    const { rows } = await owner.query<{ part: string }>(
      'select tableoid::regclass::text as part from app.event where msg_id = $1',
      [msgId],
    );
    return rows[0]?.part;
  }

  it('stores an event dated two months ahead once its partitions exist', async () => {
    await pool.query("select app.ensure_event_partitions('2099-01-01', 3)");
    await insertEvent(MSG.a, '2099-03-15T12:00:00Z');
    expect(await partitionOf(MSG.a)).toBe('app.event_2099_03');
  });

  it('puts the last instant of a month and the first of the next in different partitions', async () => {
    await pool.query("select app.ensure_event_partitions('2099-04-01', 2)");
    await insertEvent(MSG.a, '2099-04-30T23:59:59.999Z');
    await insertEvent(MSG.b, '2099-05-01T00:00:00Z');
    expect(await partitionOf(MSG.a)).toBe('app.event_2099_04');
    expect(await partitionOf(MSG.b)).toBe('app.event_2099_05');
  });

  it('uses UTC month boundaries whatever the session time zone is', async () => {
    const client = await pool.connect();
    try {
      await client.query("set time zone 'America/Los_Angeles'");
      await client.query("select app.ensure_event_partitions('2099-06-01', 1)");
      const { rows } = await client.query<{ bound: string }>(
        `select pg_get_expr(relpartbound, oid) as bound from pg_class
         where oid = 'app.event_2099_06'::regclass`,
      );
      // Rendered in the session zone: midnight UTC is 17:00 the day before in summer.
      expect(rows[0]?.bound).toContain("'2099-05-31 17:00:00-07'");
    } finally {
      await client.query('reset time zone');
      client.release();
    }
  });

  it('is idempotent: a second call creates nothing', async () => {
    await pool.query("select app.ensure_event_partitions('2099-07-01', 2)");
    const { rows } = await pool.query<{ created: number }>(
      "select app.ensure_event_partitions('2099-07-01', 2) as created",
    );
    expect(rows[0]?.created).toBe(0);
  });

  it('lets two concurrent callers create the same missing month without either failing', async () => {
    // A month no earlier run has created, so the race is real every time.
    const year = 2200 + Math.floor(Math.random() * 700);
    const month = `${year}-${String(1 + Math.floor(Math.random() * 12)).padStart(2, '0')}-01`;
    const first = await pool.connect();
    const second = await pool.connect();
    try {
      await first.query('begin');
      const created = await first.query<{ n: number }>(
        'select app.ensure_event_partitions($1) as n',
        [month],
      );
      // The second caller starts while the first has created the partition
      // but not committed. Without the lock it would try to create it too
      // and fail with "relation already exists" once the first commits.
      const racing = second.query<{ n: number }>('select app.ensure_event_partitions($1) as n', [
        month,
      ]);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await first.query('commit');
      const raced = await racing;
      expect(created.rows[0]?.n).toBe(1);
      expect(raced.rows[0]?.n).toBe(0);
    } finally {
      first.release();
      second.release();
    }
  });

  it('does not take the lock when the partition already exists', async () => {
    await pool.query("select app.ensure_event_partitions('2099-01-01', 1)");
    const holder = await pool.connect();
    const caller = await pool.connect();
    try {
      // Hold the month's lock, as an ingest transaction that just created
      // the partition would until it commits.
      await holder.query('begin');
      await holder.query("select pg_advisory_xact_lock(hashtext('app.event_2099_01'))");
      // Without the check before the lock, this would wait for the holder
      // and hit the timeout.
      await caller.query("set statement_timeout = '1s'");
      const { rows } = await caller.query<{ n: number }>(
        "select app.ensure_event_partitions('2099-01-01', 1) as n",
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
    await expect(pool.query("select app.ensure_event_partitions('2099-01-01', 0)")).rejects.toThrow(
      /between 1 and 24/,
    );
    await expect(
      pool.query("select app.ensure_event_partitions('2099-01-01', 25)"),
    ).rejects.toThrow(/between 1 and 24/);
  });

  it('fails an insert for a month with no partition, so the store must create it first', async () => {
    await expect(insertEvent(MSG.a, '2098-01-15T00:00:00Z')).rejects.toThrow(
      /no partition of relation/,
    );
  });

  it('claims a msg_id once: the second claim returns no row', async () => {
    const claim =
      'insert into app.ingest_msg (msg_id) values ($1) on conflict do nothing returning msg_id';
    const first = await pool.query(claim, [MSG.a]);
    const second = await pool.query(claim, [MSG.a]);
    expect(first.rowCount).toBe(1);
    expect(second.rowCount).toBe(0);
  });

  it('does not let the service user create tables in the app schema', async () => {
    await expect(pool.query('create table app.not_allowed (id int)')).rejects.toThrow(
      /permission denied/,
    );
  });
});
