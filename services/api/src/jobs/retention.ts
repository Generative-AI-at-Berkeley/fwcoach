import type pg from 'pg';

/**
 * Detail is kept 13 months, then its monthly partition is dropped. Summary
 * tables are kept indefinitely (ADR 0006). Departed engineers' detail is
 * purged on the offboarding cycle regardless of age.
 *
 * Dropping a partition is instant and leaves no bloat, which is why raw
 * events are partitioned by month on occurred_at.
 *
 * The job runs as the service user, so it drops nothing itself: it asks the
 * security-definer functions in db/migrations/20261214010000_retention_functions.sql,
 * which refuse a cutoff inside the window and anything but a detail
 * partition. 13 is also written there. Change both.
 */
export const DETAIL_RETENTION_MONTHS = 13;

export interface RetentionOptions {
  /** List what would go and record the run, but drop nothing. */
  dryRun?: boolean;
  /** One line per partition and a summary. Defaults to nothing. */
  log?: (line: string) => void;
}

interface Candidate {
  partition_name: string;
  parent: string;
  row_count: string;
}

/** The start of the UTC month DETAIL_RETENTION_MONTHS before `now`'s month. Everything before it goes. */
export function retentionCutoff(now: Date): string {
  const cutoff = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - DETAIL_RETENTION_MONTHS, 1),
  );
  return cutoff.toISOString().slice(0, 10);
}

/**
 * Drops detail partitions older than the cutoff (rejection months before
 * their batch months), prunes de-duplication claims, and writes one
 * retention_run row, dry runs included. Safe to re-run: each drop is its own
 * transaction, so a failure leaves every partition either gone or intact,
 * and the run row records what went. Resolves to the rows purged, or that
 * would be on a dry run, which run-job.ts records.
 */
export async function applyRetention(
  pool: pg.Pool,
  now: Date,
  { dryRun = false, log = () => undefined }: RetentionOptions = {},
): Promise<number> {
  const cutoff = retentionCutoff(now);
  const { rows: candidates } = await pool.query<Candidate>(
    'select partition_name, parent, row_count::text from app.retention_candidates($1)',
    [cutoff],
  );
  log(
    `${dryRun ? 'Dry run: would drop' : 'Dropping'} ${String(candidates.length)} partitions older than ${cutoff}`,
  );

  const dropped: string[] = [];
  let purged = 0;
  try {
    for (const candidate of candidates) {
      const rows = dryRun
        ? Number(candidate.row_count)
        : await dropPartition(pool, candidate.partition_name, cutoff);
      dropped.push(candidate.partition_name);
      purged += rows;
      log(`  ${candidate.partition_name}  ${String(rows)} rows`);
    }
    const claims = await scalar(pool, 'select app.prune_ingest_msg($1, $2)', [cutoff, dryRun]);
    purged += claims;
    log(`  ingest_msg claims before ${cutoff} minus a month  ${String(claims)} rows`);
  } finally {
    // Even when a drop fails, so the audit shows what did go. The cutoff is
    // cast in UTC, not the session's TimeZone, so the row shows the real month start.
    await pool.query(
      `insert into app.retention_run (dry_run, cutoff, partitions_dropped, rows_purged)
       values ($1, $2::date::timestamp at time zone 'UTC', $3, $4)`,
      [dryRun, cutoff, dropped, purged],
    );
  }
  log(
    `${dryRun ? 'Would purge' : 'Purged'} ${String(purged)} rows. Summary tables are not touched.`,
  );
  return purged;
}

function dropPartition(pool: pg.Pool, name: string, cutoff: string): Promise<number> {
  return scalar(pool, 'select app.drop_retention_partition($1, $2)', [name, cutoff]);
}

async function scalar(pool: pg.Pool, sql: string, params: unknown[]): Promise<number> {
  const { rows } = await pool.query<Record<string, string>>(sql, params);
  return Number(Object.values(rows[0] ?? {})[0] ?? 0);
}
