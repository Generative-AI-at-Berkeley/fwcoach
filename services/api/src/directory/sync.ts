import type { DirectoryRecord } from '@fwcoach/contracts';
import type pg from 'pg';

import type { DirectorySource } from './source.js';

export interface SyncResult {
  people: number;
  orgUnits: number;
  edgesOpened: number;
  edgesClosed: number;
  /** People this load marked as departed. */
  departed: number;
  /** Departed people this load found again and re-activated. */
  rejoined: number;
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
 * `rosterDate` is the day a complete roster describes: it lists everyone
 * employed then, so anyone in the directory it leaves out has left.
 * They get `departed_at` set to that day and their open edge closed on it.
 * Someone departed who is listed again is re-activated with a new edge.
 * Pass null for a load that lists only some people (tests, the demo's
 * extra records): it says nothing about anyone else, so nobody is marked.
 *
 * `pool` must connect as a role that may write these tables. The API's
 * service user may not (see the identity migration).
 */
export async function syncDirectory(
  pool: pg.Pool,
  source: DirectorySource,
  rosterDate: Date | null,
): Promise<SyncResult> {
  const records: DirectoryRecord[] = [];
  for await (const record of source.records()) records.push(record);
  // Oldest first, so each person's edges are opened and closed in order.
  records.sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime());

  const client = await pool.connect();
  try {
    await client.query('begin');
    // Two loads at once could both close the same edge. One waits for the other.
    await client.query('lock table app.manager_edge in share row exclusive mode');
    const asOf = rosterDate === null ? null : utcDay(rosterDate);
    const returning = await departedAmong(client, records);
    const orgUnits = await upsertOrgUnits(client, records);
    const people = await upsertEngineers(client, records);
    await requireKnownManagers(client, records);
    const result: SyncResult = {
      people,
      orgUnits,
      edgesOpened: 0,
      edgesClosed: 0,
      departed: 0,
      rejoined: returning.size,
    };
    for (const record of records) await applyEdge(client, record, result);
    for (const [employeeId, departedOn] of returning) {
      await reopenReturning(client, records, employeeId, departedOn, asOf, result);
    }
    if (asOf !== null) await markDeparted(client, records, asOf, result);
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
           department_id = excluded.department_id,
           departed_at = null`,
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
  const day = utcDay(record.effectiveFrom);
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

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** People in this load the directory marks as departed, with the day they left. */
async function departedAmong(
  client: pg.PoolClient,
  records: DirectoryRecord[],
): Promise<Map<string, string>> {
  const { rows } = await client.query<{ id: string; day: string }>(
    `select employee_id as id, (departed_at at time zone 'UTC')::date::text as day
       from app.engineer
      where departed_at is not null and employee_id = any($1::text[])`,
    [[...new Set(records.map((r) => r.employeeId))]],
  );
  return new Map(rows.map((row) => [row.id, row.day]));
}

/**
 * A departed person listed again. Their old lines match the edge closed when
 * they left, so applyEdge opens nothing for them. Open one from the roster
 * date (or, for a partial load, their latest record's date) to their latest
 * manager, unless a newer record already did.
 */
async function reopenReturning(
  client: pg.PoolClient,
  records: DirectoryRecord[],
  employeeId: string,
  departedOn: string,
  asOf: string | null,
  result: SyncResult,
): Promise<void> {
  const latest = records.filter((r) => r.employeeId === employeeId).at(-1);
  if (latest === undefined) throw new Error(`No record for returning person ${employeeId}.`);
  const from = asOf ?? utcDay(latest.effectiveFrom);
  // Back on or before the day they left would rewrite the closed edge.
  if (from <= departedOn) throw contradiction(from);
  const { rows } = await client.query(
    'select from app.manager_edge where engineer_id = $1 and valid_to is null',
    [employeeId],
  );
  if (rows.length > 0 || latest.managerId === null) return;
  await openEdge(client, latest, from, result);
}

/**
 * Everyone not in a complete roster has left on its date. People already
 * marked keep their first date, which makes a reload change nothing.
 */
async function markDeparted(
  client: pg.PoolClient,
  records: DirectoryRecord[],
  asOf: string,
  result: SyncResult,
): Promise<void> {
  const listed = [...new Set(records.map((r) => r.employeeId))];
  // Closing on asOf is only possible for an open edge that started before it.
  // Anything starting or ending after it would rewrite loaded history.
  const { rows: blocked } = await client.query(
    `select from app.engineer e
       join app.manager_edge m on m.engineer_id = e.employee_id
      where e.departed_at is null and e.employee_id <> all($1::text[])
        and (m.valid_from >= $2::date or m.valid_to > $2::date)`,
    [listed, asOf],
  );
  if (blocked.length > 0) throw contradiction(asOf);

  const { rows: departed } = await client.query<{ id: string }>(
    `update app.engineer set departed_at = $2::date::timestamp at time zone 'UTC'
      where departed_at is null and employee_id <> all($1::text[])
      returning employee_id as id`,
    [listed, asOf],
  );
  result.departed = departed.length;
  const closed = await client.query(
    'update app.manager_edge set valid_to = $2 where engineer_id = any($1::text[]) and valid_to is null',
    [departed.map((row) => row.id), asOf],
  );
  result.edgesClosed += closed.rowCount ?? 0;
}
