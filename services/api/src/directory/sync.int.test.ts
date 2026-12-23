import { fileURLToPath } from 'node:url';

import type { DirectoryRecord } from '@fwcoach/contracts';
import { generateOrg, orgRows } from '@fwcoach/testkit';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { createPool } from '../db.js';
import { createReportDb, type ReportDb } from '../routes/report-db.js';
import { csvDirectorySource } from './csv.js';
import { recordsSource } from './source.js';
import { syncDirectory } from './sync.js';

/**
 * Issue #7, acceptance 8: loading the roster twice changes nothing, and a
 * changed roster closes old edges and opens new ones without touching
 * history. Runs as the owner, which may write the org tables.
 */
const ownerUrl = process.env['DATABASE_URL'];
const appUrl = process.env['APP_DATABASE_URL'];
const FIXTURE = fileURLToPath(new URL('./fixtures/roster.synthetic.csv', import.meta.url));

const person = (
  employeeId: string,
  managerId: string | null,
  effectiveFrom: string,
): DirectoryRecord => ({
  employeeId,
  ssoSubject: null,
  workEmail: `${employeeId}@example.com`,
  displayName: `Test ${employeeId}`,
  departmentId: 'dsy-dept',
  managerId,
  effectiveFrom: new Date(`${effectiveFrom}T00:00:00Z`),
});

const BASE = [
  person('dsy-top', null, '2026-01-01'),
  person('dsy-m1', 'dsy-top', '2026-01-01'),
  person('dsy-m2', 'dsy-top', '2026-01-01'),
  person('dsy-e1', 'dsy-m1', '2026-01-01'),
];

describe.runIf(ownerUrl && appUrl)('syncDirectory', () => {
  const pool = createPool(ownerUrl ?? '');
  const owner = new pg.Client({ connectionString: ownerUrl });

  const edges = async (prefix: string) => {
    const { rows } = await owner.query<{ e: string; m: string; from: string; to: string | null }>(
      `select engineer_id as e, manager_id as m, valid_from::text as "from", valid_to::text as "to"
         from app.manager_edge where engineer_id like $1 order by engineer_id, valid_from`,
      [`${prefix}%`],
    );
    return rows;
  };
  const clean = async () => {
    for (const prefix of ['dsy-%', 'csv-%', 'syn-31-%']) {
      await owner.query('delete from app.manager_edge where engineer_id like $1', [prefix]);
      await owner.query('delete from app.engineer where employee_id like $1', [prefix]);
      await owner.query('delete from app.org_unit where id like $1', [prefix]);
    }
  };
  const sync = (records: DirectoryRecord[]) =>
    syncDirectory(pool, recordsSource('test', records), null);

  beforeAll(async () => {
    await owner.connect();
    await clean();
  });
  afterEach(clean);
  afterAll(async () => {
    await owner.end();
    await pool.end();
  });

  it('loads the synthetic CSV roster, and loading it again changes nothing', async () => {
    const source = await csvDirectorySource(FIXTURE);
    expect(await syncDirectory(pool, source, null)).toEqual({
      people: 6,
      orgUnits: 2,
      edgesOpened: 6,
      edgesClosed: 1,
      departed: 0,
      rejoined: 0,
    });
    const first = await edges('csv-');
    expect(first.filter((edge) => edge.e === 'csv-005')).toEqual([
      { e: 'csv-005', m: 'csv-002', from: '2026-01-01', to: '2026-06-01' },
      { e: 'csv-005', m: 'csv-003', from: '2026-06-01', to: null },
    ]);

    expect(await syncDirectory(pool, source, null)).toMatchObject({
      edgesOpened: 0,
      edgesClosed: 0,
    });
    expect(await edges('csv-')).toEqual(first);
  });

  it('loads generateOrg the way seedOrg lays it out', async () => {
    const people = generateOrg({
      seed: 31,
      departments: 3,
      levels: 2,
      engineersPerTeam: 3,
      reorgOn: new Date('2026-06-01T00:00:00Z'),
    });
    await sync(people);
    await sync(people);
    const expected = orgRows(people)
      .managerEdges.map((edge) => ({
        e: edge.engineerId,
        m: edge.managerId,
        from: edge.validFrom.toISOString().slice(0, 10),
        to: edge.validTo?.toISOString().slice(0, 10) ?? null,
      }))
      .sort((a, b) => a.e.localeCompare(b.e) || a.from.localeCompare(b.from));
    expect(await edges('syn-31-')).toEqual(expected);
  });

  it('closes the old edge and opens a new one when a later roster moves someone', async () => {
    await sync(BASE);
    const result = await sync([...BASE, person('dsy-e1', 'dsy-m2', '2026-06-01')]);
    expect(result).toMatchObject({ edgesOpened: 1, edgesClosed: 1 });
    expect(await edges('dsy-e1')).toEqual([
      { e: 'dsy-e1', m: 'dsy-m1', from: '2026-01-01', to: '2026-06-01' },
      { e: 'dsy-e1', m: 'dsy-m2', from: '2026-06-01', to: null },
    ]);
  });

  it('closes the edge of someone who no longer has a manager', async () => {
    await sync(BASE);
    await sync([person('dsy-m1', null, '2026-06-01')]);
    expect(await edges('dsy-m1')).toEqual([
      { e: 'dsy-m1', m: 'dsy-top', from: '2026-01-01', to: '2026-06-01' },
    ]);
  });

  it('keeps the first edge when the same manager is exported with a later date', async () => {
    await sync(BASE);
    expect(await sync([person('dsy-e1', 'dsy-m1', '2026-03-01')])).toMatchObject({
      edgesOpened: 0,
      edgesClosed: 0,
    });
  });

  it.each([
    ['a different manager on a date already loaded', person('dsy-e1', 'dsy-m2', '2026-01-01')],
    ['a manager dated before the history already loaded', person('dsy-e1', 'dsy-m2', '2025-06-01')],
  ])('refuses %s and loads nothing', async (_name, record) => {
    await sync(BASE);
    const before = await edges('dsy-');
    const renamed = { ...person('dsy-top', null, '2026-01-01'), displayName: 'Renamed' };
    await expect(sync([renamed, record])).rejects.toThrow(/contradicts reporting history/);
    expect(await edges('dsy-')).toEqual(before);
    const { rows } = await owner.query(
      "select from app.engineer where employee_id = 'dsy-top' and display_name = 'Renamed'",
    );
    expect(rows).toHaveLength(0);
  });

  it('refuses a change inside a closed span of history', async () => {
    await sync([...BASE, person('dsy-e1', 'dsy-m2', '2026-06-01')]);
    await expect(sync([person('dsy-e1', 'dsy-top', '2026-03-01')])).rejects.toThrow(
      /contradicts reporting history/,
    );
  });

  it('refuses a manager who is not in the directory', async () => {
    await expect(sync([person('dsy-e9', 'dsy-ghost', '2026-01-01')])).rejects.toThrow(
      /1 manager\(s\) who are not in it/,
    );
    expect(await edges('dsy-e9')).toEqual([]);
  });

  it('cannot run as the API service user', async () => {
    const apiPool = createPool(appUrl ?? '');
    try {
      await expect(syncDirectory(apiPool, recordsSource('test', BASE), null)).rejects.toThrow(
        /permission denied/,
      );
    } finally {
      await apiPool.end();
    }
  });
});

/**
 * A complete roster marks everyone it leaves out as departed, so these run
 * in a database of their own: in the shared one, a complete roster would
 * mark every other test file's people as departed.
 */
describe.runIf(ownerUrl && appUrl)('syncDirectory with a complete roster', () => {
  let db: ReportDb;
  const day = (text: string) => new Date(`${text}T00:00:00Z`);
  const load = (records: DirectoryRecord[], asOf: string) =>
    syncDirectory(db.owner, recordsSource('test', records), day(asOf));
  const state = async () => {
    const edges = await db.owner.query<{ e: string; m: string; from: string; to: string | null }>(
      `select engineer_id as e, manager_id as m, valid_from::text as "from", valid_to::text as "to"
         from app.manager_edge order by engineer_id, valid_from`,
    );
    const left = await db.owner.query<{ id: string; on: string }>(
      `select employee_id as id, (departed_at at time zone 'UTC')::date::text as on
         from app.engineer where departed_at is not null order by employee_id`,
    );
    return { edges: edges.rows, departed: left.rows };
  };
  const E2_BEFORE = { e: 'dsy-e2', m: 'dsy-m1', from: '2026-01-01', to: '2026-07-01' };
  const WITH_E2 = [...BASE, person('dsy-e2', 'dsy-m1', '2026-01-01')];

  beforeAll(async () => {
    db = await createReportDb(ownerUrl ?? '', appUrl ?? '');
  }, 120_000);
  afterAll(() => db.drop());

  it('marks someone missing from the roster as departed on its date and closes their edge, once', async () => {
    await load(WITH_E2, '2026-03-01');
    expect(await load(BASE, '2026-07-01')).toMatchObject({ departed: 1, edgesClosed: 1 });
    const after = await state();
    expect(after.departed).toEqual([{ id: 'dsy-e2', on: '2026-07-01' }]);
    expect(after.edges).toContainEqual(E2_BEFORE);

    expect(await load(BASE, '2026-07-01')).toMatchObject({
      departed: 0,
      edgesOpened: 0,
      edgesClosed: 0,
    });
    // A later roster that still leaves them out keeps the first date.
    await load(BASE, '2026-08-01');
    expect(await state()).toEqual(after);
  });

  it('re-activates someone who reappears, with a new edge from the roster date', async () => {
    expect(await load(WITH_E2, '2026-10-01')).toMatchObject({ rejoined: 1, edgesOpened: 1 });
    const after = await state();
    expect(after.departed).toEqual([]);
    expect(after.edges.filter((edge) => edge.e === 'dsy-e2')).toEqual([
      E2_BEFORE,
      { e: 'dsy-e2', m: 'dsy-m1', from: '2026-10-01', to: null },
    ]);
    expect(await load(WITH_E2, '2026-10-01')).toMatchObject({
      rejoined: 0,
      edgesOpened: 0,
      edgesClosed: 0,
    });
    expect(await state()).toEqual(after);
  });

  it("refuses a roster dated on or before the start of a missing person's current edge", async () => {
    const before = await state();
    await expect(load(BASE, '2026-10-01')).rejects.toThrow(/contradicts reporting history/);
    expect(await state()).toEqual(before);
  });

  it('marks nobody departed when the load is not a complete roster', async () => {
    await syncDirectory(db.owner, recordsSource('test', [BASE[0] as DirectoryRecord]), null);
    expect((await state()).departed).toEqual([]);
  });
});
