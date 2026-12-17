import { Harness } from '@fwcoach/contracts';
import { seedOrg, unseedOrg, type OrgRows, type SyntheticPerson } from '@fwcoach/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { Role } from '../auth/principal.js';
import { createPool, withCaller } from '../db.js';

/**
 * Every table the API role can read that holds an engineer's rows must be
 * under app.protect(), so a route that forgets its check still cannot return
 * someone else's rows. A new per-engineer table fails here until its
 * migration calls app.protect() or it is added below with a reason.
 */

// CI's db job runs these against a freshly migrated database.
const ownerUrl = process.env['DATABASE_URL'];
const appUrl = process.env['APP_DATABASE_URL'];

const NOT_PROTECTED: Record<string, string> = {
  // The ingest writer and the rollup job use them with no caller set
  // (docs/data-model.md). Routes read them through AccessPolicy.
  event: 'written and read without a caller',
  device: 'written and read without a caller',
  // The rule itself walks it, and the API role cannot write it.
  manager_edge: 'org table that decides access',
  // Its own policies: admins read, callers insert their own views.
  access_log: 'admin read and caller insert policies',
};

describe.runIf(ownerUrl)('row-level security coverage', () => {
  const owner = new pg.Client({ connectionString: ownerUrl });

  beforeAll(() => owner.connect());
  afterAll(() => owner.end());

  it('protects every per-engineer table the API role can read', async () => {
    const { rows } = await owner.query<{
      name: string;
      protected: boolean;
      forced: boolean;
    }>(`
      select c.relname as name,
        exists (select from pg_policies p where p.schemaname = 'app'
          and p.tablename = c.relname and p.policyname = 'individual_read') as protected,
        c.relrowsecurity and c.relforcerowsecurity as forced
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'app' and c.relkind in ('r', 'p') and not c.relispartition
        and has_table_privilege('fwcoach_app', c.oid, 'select')
        and exists (select from pg_attribute a where a.attrelid = c.oid
          and a.attname = 'engineer_id' and a.attnum > 0 and not a.attisdropped)
      order by c.relname`);

    const unprotected = rows.filter((row) => !row.protected).map((row) => row.name);
    expect(unprotected).toEqual(
      Object.keys(NOT_PROTECTED)
        .filter((name) => rows.some((row) => row.name === name))
        .sort(),
    );
    for (const row of rows.filter((r) => r.protected)) {
      expect(row.forced, `${row.name} must force row-level security`).toBe(true);
    }
  });

  it('covers the BE-3 rollups the reports read', async () => {
    const { rows } = await owner.query<{ name: string }>(`
      select tablename as name from pg_policies
      where schemaname = 'app' and policyname = 'individual_read' order by tablename`);
    expect(rows.map((row) => row.name)).toEqual(
      expect.arrayContaining([
        'request_rollup_daily',
        'session_activity_daily',
        'skill_first_observed',
        'skill_install_daily',
        'skill_inventory_snapshot',
        'skill_usage_fact',
      ]),
    );
  });
});

const REORG = new Date('2026-06-01');
const person = (
  employeeId: string,
  managerId: string | null,
  effectiveFrom = new Date('2026-01-01'),
): SyntheticPerson => ({
  employeeId,
  ssoSubject: null,
  workEmail: `${employeeId}@example.com`,
  displayName: `Test ${employeeId}`,
  departmentId: 'prt-dept',
  managerId,
  effectiveFrom,
});

// prt-moved reports to prt-old until the reorg, then to prt-new. prt-peer is
// a peer of both managers.
const ORG = [
  person('prt-top', null),
  person('prt-old', 'prt-top'),
  person('prt-new', 'prt-top'),
  person('prt-peer', 'prt-top'),
  person('prt-moved', 'prt-old'),
  person('prt-moved', 'prt-new', REORG),
];

describe.runIf(ownerUrl && appUrl)('request_rollup_daily under app.protect()', () => {
  const owner = new pg.Client({ connectionString: ownerUrl });
  const pool = createPool(appUrl ?? '');
  let rows: OrgRows;

  const daysVisibleTo = (engineerId: string) =>
    withCaller(pool, { engineerId, roles: [Role.Engineer] }, async (client) => {
      const result = await client.query<{ day: string }>(
        "select day::text from app.request_rollup_daily where engineer_id = 'prt-moved' order by day",
      );
      return result.rows.map((row) => row.day);
    });

  beforeAll(async () => {
    await owner.connect();
    rows = await seedOrg(owner, ORG);
    await owner.query(
      `insert into app.request_rollup_daily
         (day, engineer_id, harness, requests, requests_with_tokens, requests_with_total)
       select d, 'prt-moved', $2, 1, 0, 0 from unnest($1::date[]) d`,
      [['2026-05-31', '2026-06-01'], Harness.ClaudeCode],
    );
  });

  afterAll(async () => {
    await owner.query("delete from app.request_rollup_daily where engineer_id = 'prt-moved'");
    await unseedOrg(owner, rows);
    await owner.end();
    await pool.end();
  });

  it('gives the old manager the days before the reorg and the new manager the days after', async () => {
    expect(await daysVisibleTo('prt-old')).toEqual(['2026-05-31']);
    expect(await daysVisibleTo('prt-new')).toEqual(['2026-06-01']);
    expect(await daysVisibleTo('prt-top')).toEqual(['2026-05-31', '2026-06-01']);
    expect(await daysVisibleTo('prt-moved')).toEqual(['2026-05-31', '2026-06-01']);
  });

  it('shows a peer nothing, and a query with no caller nothing', async () => {
    expect(await daysVisibleTo('prt-peer')).toEqual([]);
    const { rows: none } = await pool.query(
      "select from app.request_rollup_daily where engineer_id = 'prt-moved'",
    );
    expect(none).toEqual([]);
  });
});
