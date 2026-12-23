import { api, EventType, Harness, NamePlaceholder } from '@fwcoach/contracts';
import { parseProblem } from '@fwcoach/testkit';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AggregateRoute } from '../access/small-population.js';
import { buildApp } from '../app.js';
import { Role } from '../auth/principal.js';
import { AuthMode } from '../config.js';
import { rollupDay } from '../jobs/rollup-daily.js';
import { ProblemDetail } from '../problem.js';
import { createReportDb, insertEvents, type ReportDb, type SeedEvent } from './report-db.js';

const adminUrl = process.env['DATABASE_URL'];
const appUrl = process.env['APP_DATABASE_URL'];

function daysAgo(n: number): string {
  return new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
}

// b moves from m1's team to m2's team on `reorg`, between the two rolled-up days.
const before = daysAgo(5);
const reorg = daysAgo(4);
const after = daysAgo(3);
const range = `from=${daysAgo(6)}&to=${daysAgo(0)}`;

const lead = 'be3-lead';
const m1 = 'be3-m1';
const m2 = 'be3-m2';
const a = 'be3-a';
const b = 'be3-b';
const c = 'be3-c';
const outsider = 'be3-z';
const individuals = [a, b, c, outsider];

const people: [id: string, name: string, department: string][] = [
  [lead, 'Synthetic Lead', 'ou-eng'],
  [m1, 'Synthetic Manager One', 'ou-eng'],
  [m2, 'Synthetic Manager Two', 'ou-eng'],
  [a, 'Synthetic A', 'ou-platform'],
  [b, 'Synthetic B', 'ou-platform'],
  [c, 'Synthetic C', 'ou-eng'],
  [outsider, 'Synthetic Z', 'ou-sales'],
];
const edges: [engineer: string, manager: string, from: string, to: string | null][] = [
  [m1, lead, '2026-01-01', null],
  [m2, lead, '2026-01-01', null],
  [a, m1, '2026-01-01', null],
  [b, m1, '2026-01-01', reorg],
  [b, m2, reorg, null],
  [c, m2, '2026-01-01', null],
];

function tokens(generation: string, total: number, child?: string) {
  return {
    model: { resolved: 'synthetic-model' },
    data: { generation: { id: generation }, tokens: { total } },
    ...(child && { ext: { fwcoach: { is_subagent: true, subagent_id: child } } }),
  };
}
function inventory(...skills: { id: string; name: string; scope: string; plugin?: null }[]) {
  return { ext: { fwcoach: { skills, complete_skill_scopes: [] } } };
}
const review = { id: 'acme:review', name: 'review', scope: 'plugin' };
const unused = { id: 'unused', name: 'unused', scope: 'user' };
const invokeReview = {
  data: { artifact: { name: 'review', type: 'skills', resolved: true, plugin: 'acme' } },
};
// Two skills outside the catalog, as the collector sends them (ADR 0015):
// the same placeholder ID and name, so they must not count as one skill.
const masked = {
  id: NamePlaceholder.Custom,
  name: NamePlaceholder.Custom,
  scope: 'user',
  plugin: null,
};
const invokeCustom = {
  data: { artifact: { name: NamePlaceholder.Custom, type: 'skills', resolved: true } },
};

const claude = Harness.ClaudeCode;
const events: SeedEvent[] = [
  { day: before, engineer: a, harness: claude, type: EventType.SessionStart, session: 'a-1' },
  {
    day: before,
    engineer: a,
    harness: claude,
    type: EventType.TokenUsage,
    session: 'a-1',
    payload: tokens('g1', 100),
  },
  {
    day: before,
    engineer: a,
    harness: claude,
    type: EventType.InventorySnapshot,
    payload: inventory(review, unused, masked, { ...masked, scope: 'workspace' }),
  },
  {
    day: before,
    engineer: b,
    harness: Harness.Cursor,
    type: EventType.SessionStart,
    session: 'b-1',
  },
  {
    day: before,
    engineer: b,
    harness: Harness.Cursor,
    type: EventType.TokenUsage,
    session: 'b-1',
    payload: tokens('g1', 50),
  },
  {
    day: before,
    engineer: b,
    harness: claude,
    type: EventType.InventorySnapshot,
    payload: inventory(review),
  },
  { day: after, engineer: a, harness: claude, type: EventType.SessionStart, session: 'a-3' },
  {
    day: after,
    engineer: a,
    harness: claude,
    type: EventType.TokenUsage,
    session: 'a-3',
    payload: tokens('g1', 100),
  },
  {
    day: after,
    engineer: a,
    harness: claude,
    type: EventType.TokenUsage,
    session: 'a-3',
    payload: tokens('g2', 30, 'child-1'),
  },
  {
    day: after,
    engineer: a,
    harness: claude,
    type: EventType.CommandInvoked,
    session: 'a-3',
    payload: invokeReview,
  },
  {
    day: after,
    engineer: a,
    harness: claude,
    type: EventType.CommandInvoked,
    session: 'a-3',
    payload: invokeReview,
  },
  {
    day: after,
    engineer: a,
    harness: claude,
    type: EventType.CommandInvoked,
    session: 'a-3',
    payload: invokeCustom,
  },
  {
    day: after,
    engineer: b,
    harness: Harness.Cursor,
    type: EventType.SessionStart,
    session: 'b-3',
  },
  {
    day: after,
    engineer: b,
    harness: Harness.Cursor,
    type: EventType.TokenUsage,
    session: 'b-3',
    payload: tokens('g1', 70),
  },
  { day: after, engineer: c, harness: Harness.Kiro, type: EventType.SessionStart, session: 'c-3' },
  {
    // Kiro reports credits and no tokens.
    day: after,
    engineer: c,
    harness: Harness.Kiro,
    type: EventType.TokenUsage,
    session: 'c-3',
    payload: {
      data: { generation: { id: 'g1' }, tokens: {} },
      ext: { fwcoach: { credits: { amount: 5 } } },
    },
  },
  {
    day: after,
    engineer: outsider,
    harness: claude,
    type: EventType.SessionStart,
    session: 'z-3',
  },
  {
    day: after,
    engineer: outsider,
    harness: claude,
    type: EventType.TokenUsage,
    session: 'z-3',
    payload: tokens('g1', 999),
  },
];

describe.runIf(adminUrl && appUrl)('BE-3 report routes on a seeded org', () => {
  let db: ReportDb;
  let app: FastifyInstance;

  beforeAll(async () => {
    db = await createReportDb(adminUrl ?? '', appUrl ?? '');
    await db.owner.query(
      `insert into app.org_unit (id, parent_id, name) values
         ('ou-eng', null, 'Engineering'), ('ou-platform', 'ou-eng', 'Platform'),
         ('ou-sales', null, 'Sales')`,
    );
    for (const [id, name, department] of people) {
      await db.owner.query(
        `insert into app.engineer (employee_id, work_email, display_name, department_id)
         values ($1, $1 || '@example.com', $2, $3)`,
        [id, name, department],
      );
    }
    for (const edge of edges) {
      await db.owner.query(
        'insert into app.manager_edge (engineer_id, manager_id, valid_from, valid_to) values ($1, $2, $3, $4)',
        edge,
      );
    }
    await insertEvents(db.owner, events);
    // One sourced credit rate, so Kiro's 5 credits are priced and the
    // token-total-only rows stay unpriced.
    await db.owner.query(
      `insert into app.price_book (kind, key, token_class, unit_price_usd, unit, source, effective_from)
       values ($1, $2, null, 0.04, $3, 'synthetic price list', $4)`,
      [api.PriceKind.Credit, Harness.Kiro, api.PriceUnit.PerCredit, daysAgo(30)],
    );
    await rollupDay(db.worker, before);
    await rollupDay(db.worker, after);
    app = buildApp({ pool: db.app, authMode: AuthMode.Local, logger: false });
    await app.ready();
  }, 120_000);

  afterAll(async () => {
    await app.close();
    await db.drop();
  });

  function get(path: string, engineer: string, admin = false) {
    return app.inject({
      url: path,
      headers: {
        'x-dev-engineer': engineer,
        ...(admin && { 'x-dev-roles': Role.PlatformAdmin }),
      },
    });
  }

  it('leader rollup at depth 2 equals the sum of the subtree as of each day, across a reorg', async () => {
    const res = await get(`/v1/leaders/${lead}/rollup?${range}&depth=2`, lead);
    expect(res.statusCode).toBe(200);
    const body = api.LeaderRollup.parse(res.json());
    expect(body.dataThrough).toBe(after);
    expect(body.total).toMatchObject({ engineers: 5, activeEngineers: 3, sessions: 5 });
    // 30 subagent tokens of the 350 measured in the subtree. Kiro adds none.
    expect(body.total.subagentShare).toBeCloseTo(30 / 350);
    // b's first session stays with m1 and the second goes to m2.
    expect(body.teams).toEqual([
      expect.objectContaining({ managerId: m1, engineers: 2, activeEngineers: 2, sessions: 3 }),
      expect.objectContaining({ managerId: m2, engineers: 2, activeEngineers: 2, sessions: 2 }),
    ]);
    expect(body.teams.reduce((n, team) => n + team.sessions, 0)).toBe(body.total.sessions);
    // Only c's Kiro credits have a price: 5 credits at $0.04.
    expect(body.total.cost.costUsd).toBe(0.2);
    expect(body.total.cost.costCoverage).toBeGreaterThan(0);
    expect(body.total.cost.costCoverage).toBeLessThan(1);
    expect(body.total.cost).not.toHaveProperty('explain');
  });

  it('a manager sees their own team as it was each day and nobody sideways or above', async () => {
    const own = await get(`/v1/leaders/${m1}/rollup?${range}`, m1);
    expect(api.LeaderRollup.parse(own.json()).total).toMatchObject({ engineers: 2, sessions: 3 });
    for (const target of [m2, lead]) {
      const res = await get(`/v1/leaders/${target}/rollup?${range}`, m1);
      expect(res.statusCode).toBe(403);
      expect(parseProblem(res).detail).toBe(ProblemDetail.LeaderOutOfScope);
    }
    const missing = await get(`/v1/leaders/be3-nobody/rollup?${range}`, lead, true);
    expect(missing.statusCode).toBe(404);
    expect(parseProblem(missing).detail).toBe(ProblemDetail.LeaderNotFound);
  });

  it('org overview covers child units and reports missing tokens as null with coverage 0', async () => {
    const res = await get(`/v1/org/ou-eng/overview?${range}`, lead, true);
    expect(res.statusCode).toBe(200);
    const body = api.OrgOverview.parse(res.json());
    expect(body).toMatchObject({ engineers: 6, activeEngineers: 3 });
    expect(body.harnesses).toEqual([
      expect.objectContaining({ harness: claude, tokens: 230, tokenCoverage: 1, sessions: 2 }),
      expect.objectContaining({ harness: Harness.Cursor, tokens: 120, tokenCoverage: 1 }),
      expect.objectContaining({
        harness: Harness.Kiro,
        tokens: null,
        tokenCoverage: 0,
        credits: 5,
      }),
    ]);
    // Three engineers with no session, c with one, a and b with two each.
    expect(body.sessionsPerEngineer.buckets).toEqual([
      { from: 0, to: 0, engineers: 3 },
      { from: 1, to: 1, engineers: 1 },
      { from: 2, to: 2, engineers: 2 },
    ]);

    const platform = api.OrgOverview.parse(
      (await get(`/v1/org/ou-platform/overview?${range}`, lead, true)).json(),
    );
    expect(platform.engineers).toBe(2);
    expect(platform.harnesses.map((row) => row.harness)).toEqual([claude, Harness.Cursor]);
  });

  it('explains every cost total with ?explain=true, and the lines add up to it', async () => {
    // What each line priced, without the price row's id and dates.
    const lines = (cost: api.Cost) =>
      (cost.explain ?? []).map((line) => [
        line.price.kind,
        line.price.key,
        line.price.unitPriceUsd,
        line.quantity,
        line.costUsd,
      ]);
    const kiroLine = [api.PriceKind.Credit, Harness.Kiro, '0.04', '5', '0.2'];

    const org = api.OrgOverview.parse(
      (await get(`/v1/org/ou-eng/overview?${range}&explain=true`, lead, true)).json(),
    );
    expect(org.cost.costUsd).toBe(0.2);
    expect(lines(org.cost)).toEqual([kiroLine]);
    for (const harness of org.harnesses) {
      const kiro = harness.harness === Harness.Kiro;
      expect(harness.cost.explain, harness.harness).toBeDefined();
      expect(lines(harness.cost), harness.harness).toEqual(kiro ? [kiroLine] : []);
      expect(harness.cost.costUsd).toBe(kiro ? 0.2 : null);
    }
    expect(org.harnesses.find((h) => h.harness === Harness.Kiro)?.cost.costCoverage).toBe(1);

    const leader = api.LeaderRollup.parse(
      (await get(`/v1/leaders/${lead}/rollup?${range}&depth=1&explain=true`, lead)).json(),
    );
    expect(lines(leader.total.cost)).toEqual([kiroLine]);
    expect(leader.teams.map((team) => [team.managerId, lines(team.cost)])).toEqual([
      [m1, []],
      [m2, [kiroLine]],
    ]);

    // The trend explains each day's cost on its own.
    const trend = api.OrgTrend.parse(
      (await get(`/v1/org/ou-eng/trend?${range}&explain=true`, lead, true)).json(),
    );
    expect(trend.days.map((day) => [day.day, day.cost.costUsd, lines(day.cost)])).toEqual([
      [before, null, []],
      [after, 0.2, [kiroLine]],
    ]);

    // /v1/me/data explains the caller's own cost per harness.
    const mine = api.MyData.parse((await get(`/v1/me/data?${range}&explain=true`, c)).json());
    expect(mine.harnesses.map((row) => [row.harness, row.cost.costUsd, lines(row.cost)])).toEqual([
      [Harness.Kiro, 0.2, [kiroLine]],
    ]);
    const plain = api.MyData.parse((await get(`/v1/me/data?${range}`, c)).json());
    expect(plain.harnesses[0]?.cost).not.toHaveProperty('explain');

    for (const path of [
      `/v1/org/ou-eng/overview?${range}&explain=maybe`,
      `/v1/org/ou-eng/trend?${range}&explain=maybe`,
      `/v1/leaders/${lead}/rollup?${range}&explain=maybe`,
      `/v1/me/data?${range}&explain=maybe`,
    ]) {
      const bad = await get(path, lead, true);
      expect(bad.statusCode, path).toBe(400);
      parseProblem(bad);
    }
  });

  it('says why a cost is not priced on every route that returns one', async () => {
    // Token totals without per-class counts cannot be priced. Kiro's credits are.
    const notMeasured = api.UnpricedReason.UsageNotMeasured;
    const org = api.OrgOverview.parse(
      (await get(`/v1/org/ou-eng/overview?${range}`, lead, true)).json(),
    );
    expect(org.harnesses.map((row) => [row.harness, row.cost.unpricedReason])).toEqual([
      [claude, notMeasured],
      [Harness.Cursor, notMeasured],
      [Harness.Kiro, undefined],
    ]);
    expect(org.cost).not.toHaveProperty('unpricedReason');

    const trend = api.OrgTrend.parse(
      (await get(`/v1/org/ou-eng/trend?${range}`, lead, true)).json(),
    );
    expect(trend.days.map((day) => [day.day, day.cost.unpricedReason])).toEqual([
      [before, notMeasured],
      [after, undefined],
    ]);

    const leader = api.LeaderRollup.parse(
      (await get(`/v1/leaders/${lead}/rollup?${range}&depth=1`, lead)).json(),
    );
    expect(leader.teams.map((team) => [team.managerId, team.cost.unpricedReason])).toEqual([
      [m1, notMeasured],
      [m2, undefined],
    ]);

    const mine = api.MyData.parse((await get(`/v1/me/data?${range}`, a)).json());
    expect(mine.harnesses.map((row) => [row.harness, row.cost])).toEqual([
      [claude, { costUsd: null, costCoverage: 0, unpricedReason: notMeasured }],
    ]);
  });

  it('org overview shows a manager only the days an engineer reported to them', async () => {
    const body = api.OrgOverview.parse((await get(`/v1/org/ou-eng/overview?${range}`, m2)).json());
    expect(body.engineers).toBe(2);
    // b's 50 tokens from before the reorg belong to m1's view.
    expect(body.harnesses).toEqual([
      expect.objectContaining({ harness: Harness.Cursor, tokens: 70 }),
      expect.objectContaining({ harness: Harness.Kiro, tokens: null, credits: 5 }),
    ]);
    const sideways = await get(`/v1/org/ou-sales/overview?${range}`, lead);
    expect(sideways.statusCode).toBe(403);
    expect(parseProblem(sideways).detail).toBe(ProblemDetail.OrgOutOfScope);
    const missing = await get(`/v1/org/be3-no-unit/overview?${range}`, lead, true);
    expect(missing.statusCode).toBe(404);
    expect(parseProblem(missing).detail).toBe(ProblemDetail.OrgNotFound);
  });

  it('org trend lists each rolled-up day, and its days add up to the overview', async () => {
    const res = await get(`/v1/org/ou-eng/trend?${range}`, lead, true);
    expect(res.statusCode).toBe(200);
    const body = api.OrgTrend.parse(res.json());
    expect(body.dataThrough).toBe(after);
    // Only the two rolled-up days. The days around them are not sent as zeros.
    expect(body.days).toEqual([
      {
        day: before,
        activeEngineers: 2,
        sessions: 2,
        tokens: 150,
        credits: null,
        cost: {
          costUsd: null,
          costCoverage: 0,
          unpricedReason: api.UnpricedReason.UsageNotMeasured,
        },
      },
      {
        day: after,
        activeEngineers: 3,
        sessions: 3,
        tokens: 200,
        credits: 5,
        cost: expect.objectContaining({ costUsd: 0.2 }) as unknown,
      },
    ]);
    const overview = api.OrgOverview.parse(
      (await get(`/v1/org/ou-eng/overview?${range}`, lead, true)).json(),
    );
    const sessions = overview.harnesses.reduce((n, row) => n + row.sessions, 0);
    expect(body.days.reduce((n, day) => n + day.sessions, 0)).toBe(sessions);
    expect(body.days.at(-1)?.cost.costCoverage).toBeGreaterThan(0);
  });

  it('org trend keeps the overview scope: days a person reported elsewhere are not counted', async () => {
    const body = api.OrgTrend.parse((await get(`/v1/org/ou-eng/trend?${range}`, m2)).json());
    // Before the reorg nobody in ou-eng reported to m2. After it, b and c did.
    expect(body.days.map((day) => [day.day, day.activeEngineers, day.tokens])).toEqual([
      [before, 0, null],
      [after, 2, 70],
    ]);
    expect((await get(`/v1/org/ou-sales/trend?${range}`, lead)).statusCode).toBe(403);
    expect((await get(`/v1/org/ou-eng/trend?from=${after}&to=${before}`, lead)).statusCode).toBe(
      400,
    );
  });

  it('skill adoption separates installed from invoked and lists an unused skill', async () => {
    const res = await get(`/v1/skills/adoption?${range}`, lead, true);
    expect(res.statusCode).toBe(200);
    const body = api.SkillAdoption.parse(res.json());
    expect(body.skills).toEqual([
      {
        skillId: 'acme:review',
        name: 'review',
        harness: claude,
        installedEngineers: 2,
        activeEngineers: 1,
        invocations: 2,
        medianDaysToFirstUse: 2,
        trend: [{ day: after, activeEngineers: 1 }],
        departments: [{ orgUnitId: 'ou-platform', name: 'Platform', activeEngineers: 1 }],
      },
      {
        skillId: 'unused',
        name: 'unused',
        harness: claude,
        installedEngineers: 1,
        activeEngineers: 0,
        invocations: 0,
        medianDaysToFirstUse: null,
        trend: [],
        departments: [],
      },
    ]);
    for (const skill of body.skills) {
      expect(skill.activeEngineers).toBeLessThanOrEqual(skill.installedEngineers);
    }
    expect(body.totals).toMatchObject({
      engineersInScope: people.length,
      engineersWithSkills: 2,
      engineersUsingSkills: 1,
      trend: [{ day: after, engineersUsingSkills: 1 }],
    });
  });

  it("skill adoption is limited to the caller's reports", async () => {
    const body = api.SkillAdoption.parse((await get(`/v1/skills/adoption?${range}`, m2)).json());
    // b has it installed. a's invocations are outside m2's subtree.
    expect(body.skills).toEqual([
      expect.objectContaining({ skillId: 'acme:review', installedEngineers: 1, invocations: 0 }),
    ]);
    expect((await get(`/v1/skills/adoption?${range}`, outsider)).statusCode).toBe(403);
  });

  // Runs before the findings below are seeded.
  it('practice health answers 200 with the migrated catalog and no findings', async () => {
    const res = await get(`/v1/practice/health?${range}`, lead, true);
    expect(res.statusCode).toBe(200);
    const body = api.PracticeHealth.parse(res.json());
    // Sorted by name.
    expect(body.rules.map((rule) => [rule.ruleId, rule.severity, rule.engineers])).toEqual([
      ['empty-session', api.FindingSeverity.Info, 0],
      ['tool-failures', api.FindingSeverity.Critical, 0],
      ['unlinked-subagent', api.FindingSeverity.Info, 0],
      ['long-session', api.FindingSeverity.Warning, 0],
    ]);
    expect(body.totals.engineersWithFindings).toBe(0);
  });

  // The checks below seed their own rules, so they start from an empty catalog.
  it('practice health answers 503 while the rule catalog is empty', async () => {
    await db.owner.query('delete from app.practice_rule');
    const res = await get(`/v1/practice/health?${range}`, lead, true);
    expect(res.statusCode).toBe(503);
    const body = parseProblem(res);
    expect(body.detail).toContain('No practice rules');
    // The dashboard branches on the type, never on the sentence.
    expect(body.type).toBe(api.ProblemType.RuleCatalogMissing);
  });

  describe('practice health', () => {
    const retry = { id: 'rule-retry', name: 'Long retry loop', severity: 'warning' };
    const bulk = { id: 'rule-bulk-edit', name: 'Unreviewed bulk edit', severity: 'critical' };
    const quiet = { id: 'rule-quiet', name: 'Unused rule', severity: 'info' };
    const findings: [day: string, engineer: string, rule: string, count: number][] = [
      [before, a, retry.id, 2],
      [after, a, retry.id, 1],
      [after, b, bulk.id, 1],
      [after, outsider, retry.id, 5],
    ];

    beforeAll(async () => {
      for (const rule of [retry, bulk, quiet]) {
        await db.owner.query(
          `insert into app.practice_rule (rule_id, name, description, guidance, severity)
           values ($1, $2, 'Synthetic description.', 'Synthetic guidance.', $3)`,
          [rule.id, rule.name, rule.severity],
        );
      }
      for (const finding of findings) {
        await db.owner.query(
          'insert into app.antipattern_finding (day, engineer_id, rule_id, findings) values ($1, $2, $3, $4)',
          finding,
        );
      }
    });

    it('counts engineers per rule for an admin, sorted by rule name, and lists unused rules', async () => {
      const res = await get(`/v1/practice/health?${range}`, lead, true);
      expect(res.statusCode).toBe(200);
      const body = api.PracticeHealth.parse(res.json());
      expect(body.dataThrough).toBe(after);
      expect(body.totals).toEqual({
        engineersInScope: people.length,
        activeEngineers: 4,
        engineersWithFindings: 3,
        engineersWithCritical: 1,
        trend: [
          { day: before, engineersWithFindings: 1 },
          { day: after, engineersWithFindings: 3 },
        ],
      });
      expect(body.rules.map((rule) => [rule.ruleId, rule.engineers, rule.findings])).toEqual([
        [retry.id, 2, 8],
        [bulk.id, 1, 1],
        [quiet.id, 0, 0],
      ]);
      expect(body.rules[0]).toMatchObject({
        severity: api.FindingSeverity.Warning,
        trend: [
          { day: before, engineers: 1 },
          { day: after, engineers: 2 },
        ],
        departments: [
          { orgUnitId: 'ou-platform', name: 'Platform', engineers: 1 },
          { orgUnitId: 'ou-sales', name: 'Sales', engineers: 1 },
        ],
      });
      expect(body.rules[2]).toMatchObject({ trend: [], departments: [] });
    });

    it('limits a manager to their reports as of each day', async () => {
      const body = api.PracticeHealth.parse((await get(`/v1/practice/health?${range}`, m2)).json());
      // b's critical finding is after the reorg, so it is m2's. a and the outsider are not.
      expect(body.totals).toMatchObject({ engineersWithFindings: 1, engineersWithCritical: 1 });
      expect(body.rules.map((rule) => [rule.ruleId, rule.engineers])).toEqual([
        [retry.id, 0],
        [bulk.id, 1],
        [quiet.id, 0],
      ]);
      expect((await get(`/v1/practice/health?${range}`, outsider)).statusCode).toBe(403);
    });
  });

  it('lists direct reports as of the last day by name, with signals only from visible days', async () => {
    const own = api.LeaderRollup.parse((await get(`/v1/leaders/${m1}/rollup?${range}`, m1)).json());
    // b moved to m2 before the last day, so m1 lists only a.
    expect(own.directReports).toEqual([
      {
        engineerId: a,
        name: 'Synthetic A',
        harnesses: [claude],
        skillsInstalled: 2,
        skillsNeverUsed: 1,
      },
    ]);

    const m2Rollup = api.LeaderRollup.parse(
      (await get(`/v1/leaders/${m2}/rollup?${range}`, m2)).json(),
    );
    // b's Cursor session before the reorg and inventory are m1's days, not m2's.
    expect(m2Rollup.directReports.map((r) => [r.engineerId, r.harnesses])).toEqual([
      [b, [Harness.Cursor]],
      [c, [Harness.Kiro]],
    ]);

    const top = api.LeaderRollup.parse(
      (await get(`/v1/leaders/${lead}/rollup?${range}`, lead)).json(),
    );
    expect(top.directReports.map((r) => r.name)).toEqual([
      'Synthetic Manager One',
      'Synthetic Manager Two',
    ]);
  });

  it('logs each listed report as a view, and a refused rollup logs nobody', async () => {
    const logged = async () =>
      (
        await db.owner.query<{ subject_id: string }>(
          'select subject_id from app.access_log where viewer_id = $1 and route = $2 order by subject_id',
          [m2, AggregateRoute.LeaderRollup],
        )
      ).rows.map((row) => row.subject_id);
    const start = await logged();
    expect((await get(`/v1/leaders/${m2}/rollup?${range}`, m2)).statusCode).toBe(200);
    expect(await logged()).toEqual([...start, b, c].sort());
    const afterRefusal = await logged();
    expect((await get(`/v1/leaders/${m1}/rollup?${range}`, m2)).statusCode).toBe(403);
    expect(await logged()).toEqual(afterRefusal);
  });

  it('no route orders people by usage: reports name nobody, leaders list people by name', async () => {
    const paths = [
      `/v1/org/ou-eng/overview?${range}`,
      `/v1/org/ou-eng/trend?${range}`,
      `/v1/skills/adoption?${range}`,
      `/v1/practice/health?${range}`,
    ];
    for (const path of paths) {
      const res = await get(path, lead, true);
      expect(res.statusCode, path).toBe(200);
      for (const id of individuals) expect(res.body, path).not.toContain(id);
      expect(res.body, path).not.toContain('engineerId');
    }
    const leader = api.LeaderRollup.parse(
      (await get(`/v1/leaders/${lead}/rollup?${range}&depth=2`, lead, true)).json(),
    );
    // Direct reports and teams come back by name, not by any total.
    const people = leader.directReports.map((report) => report.name);
    expect(people).toEqual([...people].sort((x, y) => x.localeCompare(y)));
    const names = leader.teams.map((team) => team.managerName);
    expect(names).toEqual([...names].sort((x, y) => x.localeCompare(y)));
  });
});
