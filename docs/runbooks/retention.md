# Retention run

[ADR 0006](../decisions/0006-retention.md): raw events and session facts are
kept 13 months, then deleted. Daily rollups and other aggregates are kept.
Departed employees' detail is purged at offboarding regardless of age.

The period is `DETAIL_RETENTION_MONTHS` in `services/api/src/jobs/retention.ts`.
It is quoted in the collection notice, so changing one means changing both.

## What it does

The job runs as the service user and can only drop what the database lets
it. The security-definer functions in
`db/migrations/20261211000000_retention_functions.sql` hold the rules:

- Only monthly partitions of `event`, `ingest_rejection` and `ingest_batch`.
  Rollups, summary tables, `access_log` and `retention_run` are never
  candidates.
- Only months that end on or before the cutoff. The cutoff is the start of
  the UTC month 13 months back, and the database refuses any later cutoff,
  whatever the caller's clock says.
- A rejection month goes before its batch month. The batch partition is
  detached, then dropped, because of the rejection foreign key.
- `ingest_msg` claims received before the cutoff minus a month are deleted.
  Their events are older than the window, so a replay of one is rejected as
  `out_of_window` before any claim is checked.
- Each drop is its own transaction with a 10-second lock timeout, so it never
  queues in front of uploads for long.

Session detail (`session_activity_daily`, behind `session_fact`) is not this
job's. The rollup job deletes its rows outside the same 13-month window on
every run, so they never appear in this job's list.

## Run it

```sh
pnpm --filter @fwcoach/api job retention     # dev, reads the root .env
node dist/jobs/cli.js retention              # inside the API image
```

1. **Dry run.** Add `--dry-run`. It prints each partition it would drop with
   its row count, and the number of `ingest_msg` claims it would prune. It
   drops nothing, but it still writes a `retention_run` row with
   `dry_run = true`.

   ```text
   Dry run: would drop 3 partitions older than 2025-11-01
     event_2025_10  48210 rows
     ingest_rejection_2025_10  37 rows
     ingest_batch_2025_10  9120 rows
     ingest_msg claims before 2025-11-01 minus a month  45102 rows
   Would purge 102469 rows. Summary tables are not touched.
   ```

2. **Verify the list.**
   - Every partition is older than the cutoff: the start of the month 13
     months back.
   - Nothing on it is a rollup table (`request_rollup_daily`,
     `skill_usage_fact`). Those are kept.
   - `access_log` is not on it. It is not purged without a separate decision.
   - The `ingest_msg` margin is a month before the cutoff, so a late retry
     of anything still in the window is de-duplicated.
3. **Live run.** The same command without the flag.
4. **Check the audit row.**

```sql
select ran_at, dry_run, partitions_dropped, rows_purged
from app.retention_run
order by ran_at desc
limit 5;
```

Every run writes one `retention_run` row, dry runs included, so deletion is
auditable. A live run should match the dry run before it.

## If it goes wrong

- **The dry run lists a partition inside the window.** Stop. Check the clock on
  the host that ran it, and `DETAIL_RETENTION_MONTHS`.
- **A live run fails halfway.** Run it again. Each partition is either gone
  or intact, and the `retention_run` row is written even on failure, listing
  what did go. A lock timeout means an upload or a report held the table.
  Retry off-peak.
- **The job refuses the cutoff.** `inside the 13-month detail window` means
  the host clock is wrong. The database checks against its own clock too.
- **Data was dropped that should not have been.** Restore from a backup into
  a scratch database and copy the lost rows back
  ([backup-restore.md](backup-restore.md)). Rollups are not rebuilt from raw
  events once those are gone.

## Departed employees

The purge at offboarding reads `engineer.departed_at` (BE-2). No ticket owns
the purge job yet. Raise it before relying on it.
