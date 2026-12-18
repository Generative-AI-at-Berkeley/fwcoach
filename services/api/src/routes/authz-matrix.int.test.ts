import { api } from '@fwcoach/contracts';
import { parseAny, seedOrg, unseedOrg, type OrgRows, type SyntheticPerson } from '@fwcoach/testkit';
import pg from 'pg';
import type { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { createPool } from '../db.js';

/**
 * The authorization matrix (issue #7, acceptance 1, 2 and 7). Every /v1
 * route is called as every kind of caller, and the expected status comes
 * from one table. A route registered without a row here fails the first test.
 *
 * The subject is amx-a2. They reported to amx-ma until the reorg and to
 * amx-mb from it, so amx-ma is the former manager and amx-mb the current one.
 */
const ownerUrl = process.env['DATABASE_URL'];
const appUrl = process.env['APP_DATABASE_URL'];

const REORG = new Date('2026-06-01T00:00:00Z');
const PRACTICE_RULE = 'amx-rule';
/** A range that ends before the reorg. */
const BEFORE_REORG = 'from=2026-03-01&to=2026-04-01';
/** A range after the reorg. The rollup reports require one. */
const AFTER_REORG = 'from=2026-07-01&to=2026-08-01';

const at = (
  employeeId: string,
  managerId: string | null,
  effectiveFrom = new Date('2026-01-01T00:00:00Z'),
): SyntheticPerson => ({
  employeeId,
  ssoSubject: null,
  workEmail: `${employeeId}@example.com`,
  displayName: `Test ${employeeId}`,
  departmentId: 'amx-dept',
  managerId,
  effectiveFrom,
});

const ORG: SyntheticPerson[] = [
  at('amx-top', null),
  at('amx-ma', 'amx-top'),
  at('amx-mb', 'amx-top'),
  at('amx-a1', 'amx-ma'),
  at('amx-a2', 'amx-ma'),
  at('amx-a2', 'amx-mb', REORG),
  at('amx-admin', null),
];

const Caller = {
  Self: 'self',
  Peer: 'peer',
  Manager: 'manager',
  SkipLevel: 'skip-level manager',
  FormerManager: 'former manager',
  Admin: 'admin',
  Anonymous: 'anonymous',
} as const;
type Caller = (typeof Caller)[keyof typeof Caller];

const HEADERS: Record<Caller, Record<string, string>> = {
  [Caller.Self]: { 'x-dev-engineer': 'amx-a2' },
  [Caller.Peer]: { 'x-dev-engineer': 'amx-a1' },
  [Caller.Manager]: { 'x-dev-engineer': 'amx-mb' },
  [Caller.SkipLevel]: { 'x-dev-engineer': 'amx-top' },
  [Caller.FormerManager]: { 'x-dev-engineer': 'amx-ma' },
  [Caller.Admin]: { 'x-dev-engineer': 'amx-admin', 'x-dev-roles': 'platform_admin' },
  [Caller.Anonymous]: {},
};

interface Row {
  name: string;
  /** The Fastify route, as registered. */
  route: string;
  path: string;
  schema: z.ZodType;
  expect: Record<Caller, number>;
}

const everyone = (status: number): Record<Caller, number> => ({
  [Caller.Self]: status,
  [Caller.Peer]: status,
  [Caller.Manager]: status,
  [Caller.SkipLevel]: status,
  [Caller.FormerManager]: status,
  [Caller.Admin]: status,
  [Caller.Anonymous]: 401,
});

const MATRIX: Row[] = [
  {
    name: 'own data',
    route: '/v1/me/data',
    path: '/v1/me/data',
    schema: api.MyData,
    expect: everyone(200),
  },
  {
    name: 'an engineer, today',
    route: '/v1/engineers/:engineerId',
    path: '/v1/engineers/amx-a2',
    schema: api.EngineerDetail,
    expect: { ...everyone(200), [Caller.Peer]: 403, [Caller.FormerManager]: 403 },
  },
  {
    name: 'an engineer, before the reorg',
    route: '/v1/engineers/:engineerId',
    path: `/v1/engineers/amx-a2?${BEFORE_REORG}`,
    schema: api.EngineerDetail,
    expect: { ...everyone(200), [Caller.Peer]: 403, [Caller.Manager]: 403 },
  },
  {
    name: 'a manager, seen from below',
    route: '/v1/engineers/:engineerId',
    path: '/v1/engineers/amx-mb',
    schema: api.EngineerDetail,
    expect: {
      ...everyone(403),
      [Caller.Manager]: 200,
      [Caller.SkipLevel]: 200,
      [Caller.Admin]: 200,
    },
  },
  {
    name: 'an ID nobody has',
    route: '/v1/engineers/:engineerId',
    path: '/v1/engineers/amx-nobody',
    schema: api.EngineerDetail,
    expect: { ...everyone(403), [Caller.Admin]: 404 },
  },
  {
    name: 'the access log',
    route: '/v1/admin/access-log',
    path: '/v1/admin/access-log',
    schema: api.AccessLog,
    expect: { ...everyone(403), [Caller.Admin]: 200 },
  },
  // The rollup reports open to anyone with someone in the scope reporting to
  // them during the range. amx-ma keeps amx-a1 after the reorg, so the former
  // manager of amx-a2 still manages in amx-dept.
  {
    name: 'org overview',
    route: '/v1/org/:orgUnitId/overview',
    path: `/v1/org/amx-dept/overview?${AFTER_REORG}`,
    schema: api.OrgOverview,
    expect: { ...everyone(200), [Caller.Self]: 403, [Caller.Peer]: 403 },
  },
  {
    name: 'org trend',
    route: '/v1/org/:orgUnitId/trend',
    path: `/v1/org/amx-dept/trend?${AFTER_REORG}`,
    schema: api.OrgTrend,
    expect: { ...everyone(200), [Caller.Self]: 403, [Caller.Peer]: 403 },
  },
  {
    name: 'leader rollup of the current manager',
    route: '/v1/leaders/:managerId/rollup',
    path: `/v1/leaders/amx-mb/rollup?${AFTER_REORG}`,
    schema: api.LeaderRollup,
    expect: {
      ...everyone(403),
      [Caller.Manager]: 200,
      [Caller.SkipLevel]: 200,
      [Caller.Admin]: 200,
    },
  },
  {
    name: 'skill adoption',
    route: '/v1/skills/adoption',
    path: `/v1/skills/adoption?${AFTER_REORG}`,
    schema: api.SkillAdoption,
    expect: { ...everyone(200), [Caller.Self]: 403, [Caller.Peer]: 403 },
  },
  {
    name: 'practice health',
    route: '/v1/practice/health',
    path: `/v1/practice/health?${AFTER_REORG}`,
    schema: api.PracticeHealth,
    expect: { ...everyone(200), [Caller.Self]: 403, [Caller.Peer]: 403 },
  },
  {
    name: 'fleet health',
    route: '/v1/fleet/health',
    path: '/v1/fleet/health',
    schema: api.FleetHealth,
    expect: { ...everyone(403), [Caller.Admin]: 200 },
  },
];

const CASES = MATRIX.flatMap((row) =>
  Object.values(Caller).map((caller) => ({
    row,
    caller,
    title: `${row.name} as ${caller}`,
    status: row.expect[caller],
  })),
);

describe.runIf(ownerUrl && appUrl)('authorization matrix', () => {
  const owner = new pg.Client({ connectionString: ownerUrl });
  const pool = createPool(appUrl ?? '');
  const app = buildApp({ pool, authMode: 'local', logger: false });
  const registered = new Set<string>();
  app.addHook('onRoute', (route) => {
    if (route.url.startsWith('/v1/') && route.method !== 'HEAD') registered.add(route.url);
  });
  let rows: OrgRows;

  beforeAll(async () => {
    await owner.connect();
    rows = await seedOrg(owner, ORG);
    // Practice health answers 503 to everyone while the catalog is empty.
    await owner.query(
      `insert into app.practice_rule (rule_id, name, description, guidance, severity)
       values ($1, 'Matrix rule', 'A synthetic rule.', 'Nothing to do.', $2)
       on conflict (rule_id) do nothing`,
      [PRACTICE_RULE, api.FindingSeverity.Info],
    );
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    await owner.query('delete from app.practice_rule where rule_id = $1', [PRACTICE_RULE]);
    await unseedOrg(owner, rows);
    await owner.end();
    await pool.end();
  });

  it('has a row for every registered /v1 route', () => {
    expect([...registered].sort()).toEqual([...new Set(MATRIX.map((row) => row.route))].sort());
  });

  it.each(CASES)('$title: $status', async ({ row, caller, status }) => {
    const res = await app.inject({ url: row.path, headers: HEADERS[caller] });
    expect(res.statusCode).toBe(status);
    // A 2xx must be the contract, anything else a problem body.
    parseAny(row.schema, res, row.path);
  });
});
