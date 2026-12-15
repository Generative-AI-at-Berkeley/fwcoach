import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import type { EventType, Harness } from '@fwcoach/contracts';
import pg from 'pg';

/**
 * A throwaway database for the report route tests. The routes answer 503
 * until BE-2's identity tables and the read grants exist, and installing
 * those in the shared test database would change what every other
 * integration file sees. So these tests migrate their own database, add the
 * identity objects when the migrations do not have them yet, and drop it all
 * afterwards.
 */

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const run = promisify(execFile);

/**
 * The parts of BE-2's schema the report queries read, with the names and
 * rules from docs/data-model.md and ADR 0010. Applied only while the
 * migrations do not create app.reports_to themselves.
 */
const identityStandIn = `
  create table app.org_unit (
    id text primary key, parent_id text references app.org_unit (id), name text not null
  );
  create table app.engineer (
    employee_id text primary key, work_email text not null unique,
    display_name text not null, department_id text not null references app.org_unit (id)
  );
  create table app.manager_edge (
    engineer_id text not null, manager_id text not null,
    valid_from date not null, valid_to date, primary key (engineer_id, valid_from)
  );
  create function app.reports_to(viewer text, subject text, as_of date) returns boolean
  language sql stable as $$
    with recursive chain as (
      select e.manager_id from app.manager_edge e
       where e.engineer_id = subject and e.valid_from <= as_of
         and (e.valid_to is null or e.valid_to > as_of)
      union
      select e.manager_id from app.manager_edge e join chain c on e.engineer_id = c.manager_id
       where e.valid_from <= as_of and (e.valid_to is null or e.valid_to > as_of)
    )
    select exists (select from chain where manager_id = viewer)
  $$;
  create function app.protect(target regclass, engineer_column name, date_column name)
  returns void language plpgsql as $$
  begin
    execute format('alter table %s enable row level security', target);
    execute format('alter table %s force row level security', target);
    execute format(
      'create policy individual_read on %s for select using ('
      '%I = current_setting(''app.engineer_id'', true)'
      ' or ''platform_admin'' = any (string_to_array(coalesce(current_setting(''app.roles'', true), ''''), '',''))'
      ' or app.reports_to(current_setting(''app.engineer_id'', true), %I, %I))',
      target, engineer_column, engineer_column, date_column);
  end
  $$;
`;

export interface ReportDb {
  /** Migration owner. Seeds identity rows and raw events. */
  owner: pg.Pool;
  /** The rollup job's role. */
  worker: pg.Pool;
  /** The login the HTTP API uses, pointed at the throwaway database. */
  appUrl: string;
  drop(): Promise<void>;
}

function withDatabase(url: string, database: string): string {
  const next = new URL(url);
  next.pathname = `/${database}`;
  return next.toString();
}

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
  const { rows } = await owner.query<{ present: boolean }>(
    "select to_regprocedure('app.reports_to(text,text,date)') is not null as present",
  );
  if (!rows[0]?.present) await owner.query(identityStandIn);
  await owner.query('grant select on app.org_unit, app.engineer, app.manager_edge to fwcoach_app');
  for (const file of [
    'enable-usage-report-reads.sql',
    'enable-skill-adoption-reads.sql',
    'enable-practice-health-reads.sql',
  ]) {
    await owner.query(await readFile(new URL(`db/${file}`, `file://${repoRoot}`), 'utf8'));
  }
  return {
    owner,
    worker,
    appUrl: withDatabase(appUrl, name),
    async drop() {
      await Promise.all([owner.end(), worker.end()]);
      await admin.query(`drop database if exists ${name} with (force)`);
      await admin.end();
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
}

/** Inserts raw events the way ingestion stores them, one per entry, at 01:00 UTC. */
export async function insertEvents(owner: pg.Pool, events: SeedEvent[]): Promise<void> {
  for (const day of new Set(events.map((event) => event.day))) {
    await owner.query('select app.ensure_event_partitions($1::date)', [day]);
  }
  await owner.query(
    `insert into app.event (msg_id, occurred_at, device_id, engineer_id, harness, event_type, session_id, payload)
     select gen_random_uuid(), (e.day || 'T01:00:00Z')::timestamptz, 'device-' || e.engineer,
       e.engineer, e.harness, e.type, e.session, coalesce(e.payload, '{}'::jsonb)
     from jsonb_to_recordset($1::jsonb) as e(
       day text, engineer text, harness text, type text, session text, payload jsonb
     )`,
    [JSON.stringify(events)],
  );
}
