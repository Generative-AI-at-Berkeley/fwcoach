import { randomUUID } from 'node:crypto';

import { seedOrg, unseedOrg, type OrgRows, type SyntheticPerson } from '@fwcoach/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { Role, type Principal } from '../auth/principal.js';
import { createPool, withCaller } from '../db.js';
import { sqlAccessPolicy } from './policy.js';

/**
 * The access rule from docs/data-model.md, as a table of cases. Seeds a
 * fixed synthetic org as the owner, then asks as each viewer through
 * `withCaller`, which sets app.engineer_id for one transaction.
 *
 * BE-2 ships `app.reports_to(viewer, subject, as_of)` and the identity
 * tables. Until they exist the cases are skipped. They switch on by
 * themselves once the migration lands, so BE-2 sees at once whether the
 * function agrees with this table.
 */

// Owner for seeding (dbmate's URL), service user for every caller-scoped query.
const ownerUrl = process.env['DATABASE_URL'];
const appUrl = process.env['APP_DATABASE_URL'];

const REORG = new Date('2026-06-01');
// access_log is append-only, so each run records against its own subject and
// a second run on the same database sees only its own row.
const COMMITTED = `acx-commit-${randomUUID()}`;
const BEFORE = '2026-03-01';
const AFTER = '2026-09-01';

const at = (
  employeeId: string,
  managerId: string | null,
  departmentId: string,
  effectiveFrom = new Date('2026-01-01'),
): SyntheticPerson => ({
  employeeId,
  ssoSubject: null,
  workEmail: `${employeeId}@example.com`,
  displayName: `Test ${employeeId}`,
  departmentId,
  managerId,
  effectiveFrom,
});

/**
 * acx-top leads acx-ma and acx-mb. acx-a1 and acx-a2 report to acx-ma, until
 * the reorg moves acx-a2 to acx-mb. acx-admin reports to nobody and is a
 * platform admin. Hand-built rather than generateOrg (BE-2), so each case
 * names a fixed relationship. Same DirectoryRecord shape, same seeding path.
 */
const ORG: SyntheticPerson[] = [
  at('acx-top', null, 'acx-dept-eng'),
  at('acx-ma', 'acx-top', 'acx-dept-a'),
  at('acx-mb', 'acx-top', 'acx-dept-b'),
  at('acx-a1', 'acx-ma', 'acx-dept-a'),
  at('acx-a2', 'acx-ma', 'acx-dept-a'),
  at('acx-a2', 'acx-mb', 'acx-dept-b', REORG),
  at('acx-b1', 'acx-mb', 'acx-dept-b'),
  at('acx-admin', null, 'acx-dept-eng'),
];

interface Case {
  name: string;
  viewer: string;
  subject: string;
  asOf: string;
  /** Whether the subject is in the viewer's subtree on that date. */
  reportsTo: boolean;
}

const SUBTREE_CASES: Case[] = [
  { name: 'direct report', viewer: 'acx-ma', subject: 'acx-a1', asOf: AFTER, reportsTo: true },
  { name: 'skip-level report', viewer: 'acx-top', subject: 'acx-a1', asOf: AFTER, reportsTo: true },
  { name: 'peer', viewer: 'acx-a1', subject: 'acx-a2', asOf: BEFORE, reportsTo: false },
  { name: 'report looking up', viewer: 'acx-a1', subject: 'acx-ma', asOf: AFTER, reportsTo: false },
  {
    name: 'manager of another subtree',
    viewer: 'acx-mb',
    subject: 'acx-a1',
    asOf: AFTER,
    reportsTo: false,
  },
  {
    name: 'departed manager, before the reorg',
    viewer: 'acx-ma',
    subject: 'acx-a2',
    asOf: BEFORE,
    reportsTo: true,
  },
  {
    name: 'departed manager, after the reorg',
    viewer: 'acx-ma',
    subject: 'acx-a2',
    asOf: AFTER,
    reportsTo: false,
  },
  {
    name: 'new manager, before the reorg',
    viewer: 'acx-mb',
    subject: 'acx-a2',
    asOf: BEFORE,
    reportsTo: false,
  },
  {
    name: 'new manager, after the reorg',
    viewer: 'acx-mb',
    subject: 'acx-a2',
    asOf: AFTER,
    reportsTo: true,
  },
  {
    name: 'skip-level across the reorg',
    viewer: 'acx-top',
    subject: 'acx-a2',
    asOf: AFTER,
    reportsTo: true,
  },
];

async function hasBe2Schema(url: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query<{ ready: boolean }>(
      `select to_regclass('app.engineer') is not null
          and to_regclass('app.manager_edge') is not null
          and to_regclass('app.org_unit') is not null
          and exists (
            select from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'app' and p.proname = 'reports_to'
          ) as ready`,
    );
    return rows[0]?.ready ?? false;
  } finally {
    await client.end();
  }
}

const ready = ownerUrl && appUrl ? await hasBe2Schema(appUrl) : false;

const principal = (engineerId: string): Principal => ({ engineerId, roles: [Role.Engineer] });

describe('access control', () => {
  describe.runIf(ready)('app.reports_to as each caller (BE-2)', () => {
    const owner = new pg.Client({ connectionString: ownerUrl });
    const pool = createPool(appUrl ?? '');
    let rows: OrgRows;

    beforeAll(async () => {
      await owner.connect();
      rows = await seedOrg(owner, ORG);
    });
    afterAll(async () => {
      await unseedOrg(owner, rows);
      await owner.end();
      await pool.end();
    });

    it.each(SUBTREE_CASES)('$name', async ({ viewer, subject, asOf, reportsTo }) => {
      const answer = await withCaller(pool, principal(viewer), async (client) => {
        const { rows } = await client.query<{ ok: boolean }>(
          "select app.reports_to(current_setting('app.engineer_id'), $1, $2::date) as ok",
          [subject, asOf],
        );
        return rows[0]?.ok;
      });
      expect(answer).toBe(reportsTo);
    });
  });

  // Row-level security on a table under app.protect(). The probe table stands
  // in for any per-engineer table another ticket protects.
  describe.runIf(ready)('a table under app.protect() (BE-2)', () => {
    const owner = new pg.Client({ connectionString: ownerUrl });
    const pool = createPool(appUrl ?? '');
    let rows: OrgRows;
    const people = [...new Set(ORG.map((p) => p.employeeId))];

    const visible = (viewer: Principal, subject?: string) =>
      withCaller(pool, viewer, async (client) => {
        const result = await client.query<{ engineer_id: string; day: string }>(
          `select engineer_id, day::text from app.access_probe
            where $1::text is null or engineer_id = $1 order by engineer_id, day`,
          [subject ?? null],
        );
        return result.rows;
      });

    beforeAll(async () => {
      await owner.connect();
      rows = await seedOrg(owner, ORG);
      await owner.query('drop table if exists app.access_probe');
      await owner.query(
        'create table app.access_probe (engineer_id text not null, day date not null)',
      );
      await owner.query("select app.protect('app.access_probe', 'engineer_id', 'day')");
      // One row per person on each side of the reorg.
      await owner.query(
        `insert into app.access_probe
         select p, d from unnest($1::text[]) p, unnest($2::date[]) d`,
        [people, [BEFORE, AFTER]],
      );
    });
    afterAll(async () => {
      await owner.query('drop table if exists app.access_probe');
      await unseedOrg(owner, rows);
      await owner.end();
      await pool.end();
    });

    it('self: an engineer sees their own rows and nobody else', async () => {
      expect(await visible(principal('acx-a1'))).toEqual([
        { engineer_id: 'acx-a1', day: BEFORE },
        { engineer_id: 'acx-a1', day: AFTER },
      ]);
    });

    it('platform admin (app.roles) sees every engineer', async () => {
      const admin = { engineerId: 'acx-admin', roles: [Role.Engineer, Role.PlatformAdmin] };
      expect(await visible(admin)).toHaveLength(people.length * 2);
    });

    it.each(SUBTREE_CASES)('$name', async ({ viewer, subject, asOf, reportsTo }) => {
      const seen = await visible(principal(viewer), subject);
      expect(seen.some((row) => row.day === asOf)).toBe(reportsTo);
    });

    it('uses the row date: the departed manager keeps pre-reorg rows only', async () => {
      expect(await visible(principal('acx-ma'), 'acx-a2')).toEqual([
        { engineer_id: 'acx-a2', day: BEFORE },
      ]);
      expect(await visible(principal('acx-mb'), 'acx-a2')).toEqual([
        { engineer_id: 'acx-a2', day: AFTER },
      ]);
    });

    it('shows no rows to a query with no caller set', async () => {
      const { rows: seen } = await pool.query('select * from app.access_probe');
      expect(seen).toEqual([]);
    });

    it('does not trust a manager role claimed in app.roles', async () => {
      const claimed = { engineerId: 'acx-a1', roles: [Role.Engineer, Role.Manager] };
      expect(await visible(claimed, 'acx-a2')).toEqual([]);
    });

    it('refuses writes from the service user: protect adds a read policy only', async () => {
      await expect(
        withCaller(pool, principal('acx-a1'), (client) =>
          client.query('insert into app.access_probe values ($1, $2)', ['acx-a1', AFTER]),
        ),
      ).rejects.toThrow(/row-level security/);
    });

    it('keeps the service user from changing who reports to whom', async () => {
      await expect(
        pool.query(
          "update app.manager_edge set manager_id = 'acx-a1' where engineer_id = 'acx-a2'",
        ),
      ).rejects.toThrow(/permission denied/);
    });

    it('refuses a column that is not a date', async () => {
      await expect(
        owner.query("select app.protect('app.access_probe', 'engineer_id', 'engineer_id')"),
      ).rejects.toThrow(/must be a date or timestamptz column/);
    });
  });

  describe.runIf(ready)('AccessPolicy (BE-2)', () => {
    const owner = new pg.Client({ connectionString: ownerUrl });
    const pool = createPool(appUrl ?? '');
    let rows: OrgRows;
    const admin = { engineerId: 'acx-admin', roles: [Role.Engineer, Role.PlatformAdmin] };
    const logged = async (subject: string) => {
      const result = await owner.query<{ viewer_id: string; route: string }>(
        'select viewer_id, route from app.access_log where subject_id = $1',
        [subject],
      );
      return result.rows;
    };

    beforeAll(async () => {
      await owner.connect();
      rows = await seedOrg(owner, ORG);
    });
    afterAll(async () => {
      await unseedOrg(owner, rows);
      await owner.end();
      await pool.end();
    });

    it.each(SUBTREE_CASES)('canViewEngineer: $name', async (c) => {
      const allowed = await withCaller(pool, principal(c.viewer), (client) =>
        sqlAccessPolicy.canViewEngineer(client, principal(c.viewer), c.subject, new Date(c.asOf)),
      );
      expect(allowed).toBe(c.reportsTo);
    });

    it('canViewEngineer allows yourself and a platform admin', async () => {
      const day = new Date(AFTER);
      const self = principal('acx-a1');
      expect(
        await withCaller(pool, self, (c) =>
          sqlAccessPolicy.canViewEngineer(c, self, 'acx-a1', day),
        ),
      ).toBe(true);
      expect(
        await withCaller(pool, admin, (c) =>
          sqlAccessPolicy.canViewEngineer(c, admin, 'acx-a1', day),
        ),
      ).toBe(true);
    });

    it('recordView commits with the transaction and rolls back with it', async () => {
      const viewer = principal('acx-ma');
      await withCaller(pool, viewer, (client) =>
        sqlAccessPolicy.recordView(client, viewer, COMMITTED, '/v1/engineers/{engineerId}'),
      );
      expect(await logged(COMMITTED)).toEqual([
        { viewer_id: 'acx-ma', route: '/v1/engineers/{engineerId}' },
      ]);

      await expect(
        withCaller(pool, viewer, async (client) => {
          await sqlAccessPolicy.recordView(
            client,
            viewer,
            'acx-rollback',
            '/v1/engineers/{engineerId}',
          );
          throw new Error('the read failed');
        }),
      ).rejects.toThrow('the read failed');
      expect(await logged('acx-rollback')).toEqual([]);
    });

    it('cannot record a view as someone else', async () => {
      const viewer = principal('acx-ma');
      await expect(
        withCaller(pool, viewer, (client) =>
          sqlAccessPolicy.recordView(
            client,
            principal('acx-mb'),
            'acx-a1',
            '/v1/engineers/{engineerId}',
          ),
        ),
      ).rejects.toThrow(/row-level security/);
    });

    it('lets only a platform admin read access_log', async () => {
      const count = (who: Principal) =>
        withCaller(pool, who, async (client) => {
          const result = await client.query('select from app.access_log where subject_id = $1', [
            COMMITTED,
          ]);
          return result.rowCount;
        });
      expect(await count(principal('acx-ma'))).toBe(0);
      expect(await count(admin)).toBe(1);
    });

    it('keeps access_log append-only for the service user', async () => {
      await expect(
        withCaller(pool, admin, (client) => client.query('delete from app.access_log')),
      ).rejects.toThrow(/permission denied/);
      await expect(
        withCaller(pool, admin, (client) => client.query("update app.access_log set route = 'x'")),
      ).rejects.toThrow(/permission denied/);
    });
  });
});
