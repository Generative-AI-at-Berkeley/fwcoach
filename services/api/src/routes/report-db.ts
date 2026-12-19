import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import type { EventType, Harness } from '@fwcoach/contracts';
import pg from 'pg';

import { createPool } from '../db.js';

/**
 * A throwaway database for the report route tests. They seed a whole org
 * with fixed IDs and count everyone in it, so they need a directory no other
 * integration file writes to. They migrate their own database and drop it
 * afterwards.
 */

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const run = promisify(execFile);

export interface ReportDb {
  /** Migration owner. Seeds identity rows and raw events. */
  owner: pg.Pool;
  /** The rollup job's role. */
  worker: pg.Pool;
  /** The HTTP API's pool, as the API's login on the throwaway database. */
  app: pg.Pool;
  /** Ends all three pools, then drops the database. */
  drop(): Promise<void>;
}

function withDatabase(url: string, database: string): string {
  const next = new URL(url);
  next.pathname = `/${database}`;
  return next.toString();
}

/** Postgres `admin_shutdown`: the session was terminated, here by `drop database ... with (force)`. */
const ADMIN_SHUTDOWN = '57P01';

export async function createReportDb(adminUrl: string, appUrl: string): Promise<ReportDb> {
  const name = `fwcoach_be3_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = new pg.Pool({ connectionString: adminUrl, max: 1 });
  // The name is generated above from hex characters, so it is safe to inline.
  await admin.query(`create database ${name}`);
  const ownerUrl = withDatabase(adminUrl, name);
  await run('pnpm', ['exec', 'dbmate', '--url', ownerUrl, '--no-dump-schema', 'up'], {
    cwd: repoRoot,
  });
  const owner = new pg.Pool({ connectionString: ownerUrl });
  const worker = new pg.Pool({ connectionString: ownerUrl, options: '-c role=fwcoach_rollup' });
  const app = createPool(withDatabase(appUrl, name));
  // pool.end() can resolve while a connection is still closing. The forced
  // drop below then terminates it (57P01), and with no listener that error
  // fails the whole run as unhandled. That one is expected. Any other idle
  // error is kept and thrown from drop().
  const idleErrors: Error[] = [];
  const onIdleError = (error: Error & { code?: string }) => {
    if (error.code !== ADMIN_SHUTDOWN) idleErrors.push(error);
  };
  owner.on('error', onIdleError);
  worker.on('error', onIdleError);
  app.on('error', onIdleError);
  return {
    owner,
    worker,
    app,
    async drop() {
      await Promise.all([owner.end(), worker.end(), app.end()]);
      await admin.query(`drop database if exists ${name} with (force)`);
      await admin.end();
      const [unexpected] = idleErrors;
      if (unexpected !== undefined) throw unexpected;
    },
  };
}

export interface SeedEvent {
  day: string;
  engineer: string;
  harness: Harness;
  type: EventType;
  session?: string;
  payload?: object;
  /** UTC time of day, HH:MM:SS. 01:00:00 when left out. */
  at?: string;
}

/** Inserts raw events the way ingestion stores them, one per entry, at 01:00 UTC unless `at` says otherwise. */
export async function insertEvents(owner: pg.Pool, events: SeedEvent[]): Promise<void> {
  for (const day of new Set(events.map((event) => event.day))) {
    await owner.query('select app.ensure_event_partitions($1::date)', [day]);
  }
  await owner.query(
    `insert into app.event (msg_id, occurred_at, device_id, engineer_id, harness, event_type, session_id, payload)
     select gen_random_uuid(), (e.day || 'T' || coalesce(e.at, '01:00:00') || 'Z')::timestamptz, 'device-' || e.engineer,
       e.engineer, e.harness, e.type, e.session, coalesce(e.payload, '{}'::jsonb)
     from jsonb_to_recordset($1::jsonb) as e(
       day text, engineer text, harness text, type text, session text, payload jsonb, at text
     )`,
    [JSON.stringify(events)],
  );
}
