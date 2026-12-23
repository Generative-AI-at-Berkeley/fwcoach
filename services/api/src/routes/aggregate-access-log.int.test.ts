import { api } from '@fwcoach/contracts';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AggregateRoute } from '../access/small-population.js';
import { buildApp } from '../app.js';
import { Role } from '../auth/principal.js';
import { AuthMode } from '../config.js';
import { createReportDb, type ReportDb } from './report-db.js';

/**
 * An aggregate over fewer than five people effectively shows each of them,
 * so it writes access_log for each one. A larger scope writes nothing.
 */

const adminUrl = process.env['DATABASE_URL'];
const appUrl = process.env['APP_DATABASE_URL'];

function daysAgo(n: number): string {
  return new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
}
const range = `from=${daysAgo(6)}&to=${daysAgo(0)}`;

const admin = 'agg-admin';
// Small: a manager with two reports in their own unit.
const smallLead = 'agg-s';
const smallTeam = ['agg-s1', 'agg-s2'];
// Large: six reports in another unit, one of them a manager of one person.
const bigLead = 'agg-b';
const bigTeam = ['agg-b1', 'agg-b2', 'agg-b3', 'agg-b4', 'agg-b5'];
const subLead = 'agg-bm';
const subReport = 'agg-bx';

const people: [id: string, department: string][] = [
  [admin, 'agg-other'],
  [smallLead, 'agg-small'],
  ...smallTeam.map((id): [string, string] => [id, 'agg-small']),
  [bigLead, 'agg-big'],
  ...bigTeam.map((id): [string, string] => [id, 'agg-big']),
  [subLead, 'agg-big'],
  [subReport, 'agg-big'],
];
const edges: [engineer: string, manager: string][] = [
  ...smallTeam.map((id): [string, string] => [id, smallLead]),
  ...bigTeam.map((id): [string, string] => [id, bigLead]),
  [subLead, bigLead],
  [subReport, subLead],
];

describe.runIf(adminUrl && appUrl)('access_log for aggregates of small populations', () => {
  let db: ReportDb;
  let app: FastifyInstance;

  beforeAll(async () => {
    db = await createReportDb(adminUrl ?? '', appUrl ?? '');
    await db.owner.query(
      `insert into app.org_unit (id, parent_id, name) values
         ('agg-small', null, 'Small unit'), ('agg-big', null, 'Big unit'),
         ('agg-other', null, 'Other unit')`,
    );
    for (const [id, department] of people) {
      await db.owner.query(
        `insert into app.engineer (employee_id, work_email, display_name, department_id)
         values ($1, $1 || '@example.com', 'Synthetic ' || $1, $2)`,
        [id, department],
      );
    }
    for (const [engineer, manager] of edges) {
      await db.owner.query(
        `insert into app.manager_edge (engineer_id, manager_id, valid_from) values ($1, $2, '2026-01-01')`,
        [engineer, manager],
      );
    }
    app = buildApp({ pool: db.app, authMode: AuthMode.Local, logger: false });
    await app.ready();
  }, 120_000);

  afterAll(async () => {
    await app.close();
    await db.drop();
  });

  // access_log is append-only, so each test starts from the rows already there.
  let before = 0;
  beforeEach(async () => {
    const { rows } = await db.owner.query<{ n: number }>(
      'select count(*)::int as n from app.access_log',
    );
    before = rows[0]?.n ?? 0;
  });

  async function logged(): Promise<{ viewer: string; subject: string; route: string }[]> {
    const { rows } = await db.owner.query<{ viewer: string; subject: string; route: string }>(
      `select viewer_id as viewer, subject_id as subject, route from app.access_log
       order by id offset $1`,
      [before],
    );
    return rows;
  }

  function get(path: string, engineer: string, asAdmin = false) {
    return app.inject({
      url: path,
      headers: {
        'x-dev-engineer': engineer,
        ...(asAdmin && { 'x-dev-roles': Role.PlatformAdmin }),
      },
    });
  }

  const rowsFor = (viewer: string, subjects: string[], route: AggregateRoute) =>
    [...subjects].sort().map((subject) => ({ viewer, subject, route }));

  it('org overview and trend of a unit under five people log each of them', async () => {
    const overview = await get(`/v1/org/agg-small/overview?${range}`, admin, true);
    expect(overview.statusCode).toBe(200);
    expect(api.OrgOverview.parse(overview.json()).engineers).toBe(3);
    const trend = await get(`/v1/org/agg-small/trend?${range}`, admin, true);
    expect(trend.statusCode).toBe(200);
    const unit = [smallLead, ...smallTeam];
    expect(await logged()).toEqual([
      ...rowsFor(admin, unit, AggregateRoute.OrgOverview),
      ...rowsFor(admin, unit, AggregateRoute.OrgTrend),
    ]);
  });

  it('org overview and trend of five or more people log nothing', async () => {
    const overview = await get(`/v1/org/agg-big/overview?${range}`, admin, true);
    expect(api.OrgOverview.parse(overview.json()).engineers).toBe(8);
    expect((await get(`/v1/org/agg-big/trend?${range}`, admin, true)).statusCode).toBe(200);
    expect(await logged()).toEqual([]);
  });

  it('a leader rollup of a small team logs each member', async () => {
    const res = await get(`/v1/leaders/${smallLead}/rollup?${range}`, smallLead);
    expect(api.LeaderRollup.parse(res.json()).total.engineers).toBe(2);
    expect(await logged()).toEqual(rowsFor(smallLead, smallTeam, AggregateRoute.LeaderRollup));
  });

  it('a large leader rollup logs the members of a team under five and each named report', async () => {
    const res = await get(`/v1/leaders/${bigLead}/rollup?${range}`, bigLead);
    const body = api.LeaderRollup.parse(res.json());
    expect(body.total.engineers).toBe(7);
    expect(body.teams).toEqual([expect.objectContaining({ managerId: subLead, engineers: 1 })]);
    // The six direct reports are named in directReports, so each is a view.
    const named = [...bigTeam, subLead];
    expect(body.directReports.map((report) => report.engineerId).sort()).toEqual(named.sort());
    expect(await logged()).toEqual(
      rowsFor(bigLead, [...named, subReport], AggregateRoute.LeaderRollup),
    );
  });

  it('a 403 logs nothing', async () => {
    expect((await get(`/v1/leaders/${bigLead}/rollup?${range}`, smallLead)).statusCode).toBe(403);
    expect((await get(`/v1/org/agg-big/overview?${range}`, smallLead)).statusCode).toBe(403);
    expect(await logged()).toEqual([]);
  });

  it('skill adoption and practice health for a small scope log each person in it', async () => {
    const skills = await get(`/v1/skills/adoption?${range}`, smallLead);
    expect(api.SkillAdoption.parse(skills.json()).totals.engineersInScope).toBe(2);
    const practice = await get(`/v1/practice/health?${range}`, smallLead);
    expect(api.PracticeHealth.parse(practice.json()).totals.engineersInScope).toBe(2);
    expect(await logged()).toEqual([
      ...rowsFor(smallLead, smallTeam, AggregateRoute.SkillAdoption),
      ...rowsFor(smallLead, smallTeam, AggregateRoute.PracticeHealth),
    ]);
  });

  it('skill adoption and practice health for five or more people log nothing', async () => {
    const skills = await get(`/v1/skills/adoption?${range}`, bigLead);
    expect(api.SkillAdoption.parse(skills.json()).totals.engineersInScope).toBe(7);
    const practice = await get(`/v1/practice/health?${range}`, bigLead);
    expect(api.PracticeHealth.parse(practice.json()).totals.engineersInScope).toBe(7);
    expect(await logged()).toEqual([]);
  });
});
