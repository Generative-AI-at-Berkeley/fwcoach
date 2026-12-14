import { loadJobConfig } from '../config.js';
import { createPool } from '../db.js';
import { loadSeed, readSeed } from '../pricing/seed.js';
import { applyRetention } from './retention.js';
import { rollupDay, rollupDirtyDays } from './rollup-daily.js';
import { JobName, runJob } from './run-job.js';

/**
 * Entry point for scheduled jobs. Jobs must be safe to re-run.
 *   dev:    pnpm --filter @fwcoach/api job rollup 2026-12-01
 *   image:  node dist/jobs/cli.js rollup 2026-12-01
 * With no date, rollup runs for yesterday (UTC): the last complete day.
 *   prices: pnpm --filter @fwcoach/api job prices "$PWD/db/seeds/price_book.json"
 * loads the price book seed. It only adds rows, so it is safe on any database.
 * Retention takes --dry-run to list what it would drop without dropping it:
 *   pnpm --filter @fwcoach/api job retention --dry-run
 * Set JOB_METRICS_DIR to record each run for node_exporter (docs/observability.md).
 */
// The retention plan goes to stdout for whoever ran the job (a terminal or
// the scheduler's log). It names partitions and counts, never row content.
const [name, arg, explicitDay, extra] = process.argv.slice(2);
const config = loadJobConfig(name === JobName.Rollup);
// A rollup scans a whole day, which can outlast the per-request statement
// timeout. The other timeouts still apply.
const pool = createPool(config.databaseUrl, { ...config.db, statementTimeoutMs: 0 });
const metricsDir = config.jobMetricsDir;

try {
  if (name === JobName.Rollup) {
    if (extra || (arg === '--day') !== (explicitDay !== undefined)) {
      throw new Error('Use rollup [--day YYYY-MM-DD | --dirty].');
    }
    if (arg === '--dirty') {
      await runJob(JobName.Rollup, () => rollupDirtyDays(pool), { metricsDir });
    } else {
      const day = explicitDay ?? arg ?? yesterdayUtc();
      const dataThrough = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000);
      await runJob(
        JobName.Rollup,
        async () => {
          const dirty = arg === undefined ? await rollupDirtyDays(pool) : 0;
          return dirty + (await rollupDay(pool, day));
        },
        { metricsDir, dataThrough },
      );
    }
  } else if (name === JobName.Retention) {
    const dryRun = arg === '--dry-run';
    if ((arg !== undefined && !dryRun) || explicitDay !== undefined)
      throw new Error('Use retention [--dry-run].');
    await runJob(
      JobName.Retention,
      () =>
        applyRetention(pool, new Date(), {
          dryRun,
          log: (line) => {
            process.stdout.write(`${line}\n`);
          },
        }),
      { metricsDir },
    );
  } else if (name === JobName.Prices) {
    if (arg === undefined) throw new Error('Pass the seed file: prices <path to price_book.json>.');
    const seed = await readSeed(arg);
    await runJob(JobName.Prices, () => loadSeed(pool, seed), { metricsDir });
  } else {
    throw new Error(`Unknown job "${name ?? ''}". Expected rollup, retention or prices.`);
  }
} finally {
  await pool.end();
}

function yesterdayUtc(): string {
  return new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
}
