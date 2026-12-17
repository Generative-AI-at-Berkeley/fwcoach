import type { DirectoryRecord } from '@fwcoach/contracts';
import type pg from 'pg';

import type { DirectorySource } from './source.js';

export interface SyncResult {
  people: number;
  orgUnits: number;
  edgesOpened: number;
  edgesClosed: number;
}

/**
 * Loads a directory source into engineer, org_unit and manager_edge, in one
 * transaction. Safe to run again: the same source changes nothing.
 *
 * History is never rewritten. A person's new manager closes the current edge
 * on the record's effective date and opens another. A record that would
 * change what an existing edge already says about the past fails the whole
 * load, because access to old rows depends on those edges.
 *
 * `pool` must connect as a role that may write these tables. The API's
 * service user may not (see the identity migration).
 */
export async function syncDirectory(pool: pg.Pool, source: DirectorySource): Promise<SyncResult> {
  const records: DirectoryRecord[] = [];
  for await (const record of source.records()) records.push(record);
  // Oldest first, so each person's edges are opened and closed in order.
  records.sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime());

  const client = await pool.connect();
  try {
    await client.query('begin');
    // Two loads at once could both close the same edge. One waits for the other.
    await client.query('lock table app.manager_edge in share row exclusive mode');
    const orgUnits = await upsertOrgUnits(client, records);
    const people = await upsertEngineers(client, records);
    await requireKnownManagers(client, records);
    const result: SyncResult = { people, orgUnits, edgesOpened: 0, edgesClosed: 0 };
    for (const record of records) await applyEdge(client, record, result);
    await client.query('commit');
    return result;
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}

async function upsertOrgUnits(client: pg.PoolClient, records: DirectoryRecord[]): Promise<number> {
  const ids = [...new Set(records.map((r) => r.departmentId))];
  // The export carries no department names, so the ID is the name until it does.
  await client.query(
    `insert into app.org_unit (id, name)
     select id, id from unnest($1::text[]) id
     on conflict (id) do nothing`,
    [ids],
  );
  return ids.length;
}

/** One row per person. Their latest record wins. */
async function upsertEngineers(client: pg.PoolClient, records: DirectoryRecord[]): Promise<number> {
  const latest = new Map(records.map((r) => [r.employeeId, r]));
  const people = [...latest.values()];
  await client.query(
    `insert into app.engineer (employee_id, sso_subject, work_email, display_name, department_id)
     select * from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[])
     on conflict (employee_id) do update
       set sso_subject = excluded.sso_subject,
           work_email = excluded.work_email,
           display_name = excluded.display_name,
           department_id = excluded.department_id`,
    [
      people.map((p) => p.employeeId),
      people.map((p) => p.ssoSubject),
      people.map((p) => p.workEmail.toLowerCase()),
      people.map((p) => p.displayName),
      people.map((p) => p.departmentId),
    ],
  );
  return people.length;
}

async function requireKnownManagers(
  client: pg.PoolClient,
  records: DirectoryRecord[],
): Promise<void> {
  const managers = [...new Set(records.flatMap((r) => r.managerId ?? []))];
  const { rows } = await client.query<{ unknown: number }>(
    `select count(*)::int as unknown
       from unnest($1::text[]) m
      where not exists (select from app.engineer e where e.employee_id = m)`,
    [managers],
  );
  const unknown = rows[0]?.unknown ?? 0;
  if (unknown > 0) {
    throw new Error(
      `Directory names ${String(unknown)} manager(s) who are not in it. Nothing was loaded. Fix the export and run again.`,
    );
  }
}

/**
 * Applies one record: "from `day`, this person reports to `managerId`".
 * Only edges that cover `day` or start after it matter. Anything that ended
 * before it is settled history.
 */
async function applyEdge(
  client: pg.PoolClient,
  record: DirectoryRecord,
  result: SyncResult,
): Promise<void> {
  const day = record.effectiveFrom.toISOString().slice(0, 10);
  const { rows } = await client.query<{ manager_id: string; valid_from: string; open: boolean }>(
    `select manager_id, valid_from::text, valid_to is null as open
       from app.manager_edge
      where engineer_id = $1 and (valid_to is null or valid_to > $2)
      order by valid_from`,
    [record.employeeId, day],
  );
  // The exclusion constraint allows at most one edge per day.
  const covering = rows.find((edge) => edge.valid_from <= day);
  const later = rows.filter((edge) => edge.valid_from > day);

  if (covering === undefined) {
    if (record.managerId === null) return;
    // Backdating before a loaded edge would hand out access to old rows.
    if (later.length > 0) throw contradiction(day);
    await openEdge(client, record, day, result);
    return;
  }
  // Already loaded, or the same manager exported again with a later date.
  if (covering.manager_id === record.managerId) return;
  // A different manager. Only the current edge may be closed, and only from a later day.
  if (!covering.open || covering.valid_from === day || later.length > 0) throw contradiction(day);

  await client.query(
    'update app.manager_edge set valid_to = $3 where engineer_id = $1 and valid_from = $2',
    [record.employeeId, covering.valid_from, day],
  );
  result.edgesClosed += 1;
  if (record.managerId !== null) await openEdge(client, record, day, result);
}

function contradiction(day: string): Error {
  return new Error(
    `A directory record effective ${day} contradicts reporting history already loaded. Nothing was loaded. History is never rewritten: correct the export, or add a change with a later date.`,
  );
}

async function openEdge(
  client: pg.PoolClient,
  record: DirectoryRecord,
  day: string,
  result: SyncResult,
): Promise<void> {
  await client.query(
    'insert into app.manager_edge (engineer_id, manager_id, valid_from) values ($1, $2, $3)',
    [record.employeeId, record.managerId, day],
  );
  result.edgesOpened += 1;
}
