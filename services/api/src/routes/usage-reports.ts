import { api, HarnessSchema } from '@fwcoach/contracts';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';

import type { AccessPolicy } from '../access/policy.js';
import { AggregateRoute, recordSmallPopulations } from '../access/small-population.js';
import { Role } from '../auth/principal.js';
import { withCaller } from '../db.js';
import {
  costTotal,
  mergeCostLines,
  readCostLines,
  readUnpricedRequests,
  type CostFacts,
  type UnpricedRequests,
} from '../pricing/cost-totals.js';
import { problem, ProblemDetail } from '../problem.js';
import { ExplainQuery } from './query.js';
import { dataThrough, reportPolicyReady, reportRange } from './report-scope.js';

const depthQuery = z.looseObject({
  depth: z.coerce.number().int().positive().max(2147483647).default(1),
});

const measurements = `
  facts as (
    select r.day, r.engineer_id, r.harness, r.requests, r.requests_with_total as measured,
      r.tokens_total as tokens, r.tokens_subagent as subagent, r.credits, null::text as started,
      r.cost_usd, r.requests * coalesce(r.cost_coverage, 0) as priced
    from app.request_rollup_daily r join member m using (day, engineer_id)
    union all
    select s.day, s.engineer_id, s.harness, 0, 0, null, null, null,
      case when started_at is not null then session_id end, null, 0
    from app.session_activity_daily s join member m using (day, engineer_id)
  )
  select engineer_id as engineer, harness, sum(requests)::float8 as requests,
    sum(measured)::float8 as measured, sum(tokens)::float8 as tokens,
    sum(subagent)::float8 as subagent, sum(credits)::float8 as credits,
    count(distinct started)::int as sessions,
    sum(cost_usd)::text as cost_usd, sum(priced)::float8 as priced_requests
  from facts group by engineer_id, harness`;

type Usage = {
  engineer: string;
  harness: string;
  requests: number;
  measured: number;
  tokens: number | null;
  subagent: number | null;
  credits: number | null;
  sessions: number;
  cost_usd: string | null;
  priced_requests: number;
};

function sum(rows: Usage[], field: 'tokens' | 'subagent' | 'credits') {
  const known = rows.flatMap((row) => row[field] ?? []);
  return known.length === 0 ? null : known.reduce((a, b) => a + b, 0);
}

function costFacts(rows: Usage[]): CostFacts[] {
  return rows.map((row) => ({
    costUsd: row.cost_usd,
    requests: row.requests,
    pricedRequests: row.priced_requests,
  }));
}

function summary(
  rows: Usage[],
  engineers: number,
  unpriced: readonly UnpricedRequests[],
  explain?: api.CostLine[],
) {
  const tokens = sum(rows, 'tokens');
  const subagent = sum(rows, 'subagent');
  return {
    engineers,
    activeEngineers: new Set(rows.map((row) => row.engineer)).size,
    sessions: rows.reduce((total, row) => total + row.sessions, 0),
    cost: costTotal(costFacts(rows), unpriced, explain),
    subagentShare: tokens && subagent !== null ? subagent / tokens : null,
  };
}

function distribution(ids: string[], rows: Usage[]) {
  const totals = new Map(ids.map((id) => [id, 0]));
  for (const row of rows) totals.set(row.engineer, (totals.get(row.engineer) ?? 0) + row.sessions);
  const sorted = [...totals.values()].sort((a, b) => a - b);
  const counts = new Map<number, number>();
  for (const n of sorted) counts.set(n, (counts.get(n) ?? 0) + 1);
  return {
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1] ?? null,
    p90: sorted[Math.ceil(sorted.length * 0.9) - 1] ?? null,
    buckets: [...counts].map(([n, engineers]) => ({ from: n, to: n, engineers })),
  };
}

const days = `select day from app.rollup_day where day >= $1 and day < $2
  union select $1::date`;
// A unit covers its whole subtree of the department tree. "union" drops
// repeats, so a cycle in parent_id ends the recursion instead of looping.
const orgMembership = `select e.employee_id as engineer_id, d.day
  from app.engineer e cross join (${days}) d
  where e.department_id in (
      with recursive unit(id) as (
        select $3::text union select o.id from app.org_unit o join unit on o.parent_id = unit.id
      ) select id from unit)
    and ($5 or app.reports_to($4, e.employee_id, d.day))`;
const leaderMembership = `select e.employee_id as engineer_id, d.day
  from app.engineer e cross join (${days}) d
  where app.reports_to($3, e.employee_id, d.day)
    and ($5 or $4 = $3 or app.reports_to($4, $3, d.day))
    and ($5 or app.reports_to($4, e.employee_id, d.day))`;

/**
 * The target's direct reports on the last day of the range, by name, with
 * enablement signals only: tools used and skills installed but never used.
 * Never volume, never ordered by usage (spec 8). A person is listed only if
 * the caller may view them on that day (app.can_view, the rule the engineer
 * page uses), so every listed link opens. Signals come from days in
 * `leaderMembership`, so a range spanning a reorg shows only the days the
 * caller may see. Params extend the leader params with `$6`, the roles.
 */
const directReportsQuery = `
  with member as (${leaderMembership}),
  reports as (
    select e.employee_id as id, e.display_name as name
    from app.manager_edge edge join app.engineer e on e.employee_id = edge.engineer_id
    where edge.manager_id = $3
      and edge.valid_from < $2 and (edge.valid_to is null or edge.valid_to >= $2)
      and app.can_view($4, $6, e.employee_id, $2::date - 1)
  ),
  latest as (
    select i.engineer_id, max(i.day) as day
    from app.skill_install_daily i join member m using (day, engineer_id)
    group by i.engineer_id
  ),
  installed as (
    select i.engineer_id, i.harness, i.skill_id
    from app.skill_install_daily i join latest using (engineer_id, day)
  ),
  used as (
    select distinct u.engineer_id, u.harness, u.skill_id
    from app.skill_usage_fact u join member m using (day, engineer_id)
  ),
  tools as (
    select distinct s.engineer_id, s.harness
    from app.session_activity_daily s join member m using (day, engineer_id)
    where s.harness = any($7::text[])
  )
  select r.id as "engineerId", r.name,
    coalesce((select array_agg(t.harness order by t.harness) from tools t
      where t.engineer_id = r.id), '{}') as harnesses,
    (select count(*) from installed i where i.engineer_id = r.id)::int as "skillsInstalled",
    (select count(*) from installed i where i.engineer_id = r.id and not exists (
      select 1 from used u where u.engineer_id = i.engineer_id
        and u.harness = i.harness and u.skill_id = i.skill_id))::int as "skillsNeverUsed"
  from reports r order by r.name, r.id`;

type OrgScope =
  | { ok: true; unit: { id: string; name: string }; roster: string[] }
  | { ok: false; status: 403 | 404 | 503; detail: ProblemDetail };

/**
 * Who the org routes count, and whether the caller may see them. Params are
 * `[from, to, orgUnitId, callerId, admin]`, as `orgMembership` reads them.
 */
async function orgScope(
  client: pg.PoolClient,
  params: unknown[],
  admin: boolean,
): Promise<OrgScope> {
  if (!(await reportPolicyReady(client)))
    return { ok: false, status: 503, detail: ProblemDetail.ReportsUnavailable };
  const roster = await client.query<{ engineer_id: string }>(
    `select distinct engineer_id from (${orgMembership}) member`,
    params,
  );
  if (!admin && roster.rows.length === 0)
    return { ok: false, status: 403, detail: ProblemDetail.OrgOutOfScope };
  const unit = await client.query<{ id: string; name: string }>(
    'select id, name from app.org_unit where id = $1',
    [params[2]],
  );
  if (!unit.rows[0]) return { ok: false, status: 404, detail: ProblemDetail.OrgNotFound };
  return { ok: true, unit: unit.rows[0], roster: roster.rows.map((row) => row.engineer_id) };
}

/**
 * Org totals for each finished rollup day in the range. A day with no rollup
 * yet has no row in `rollup_day`, so it is left out rather than sent as zero.
 * Sessions count on the day they started, as the overview counts them.
 */
const orgTrend = `
  with member as (${orgMembership}),
  facts as (
    select r.day, r.engineer_id, r.requests, r.tokens_total as tokens, r.credits,
      0 as started, r.cost_usd, r.requests * coalesce(r.cost_coverage, 0) as priced
    from app.request_rollup_daily r join member m using (day, engineer_id)
    union all
    select s.day, s.engineer_id, 0, null, null, (s.started_at is not null)::int, null, 0
    from app.session_activity_daily s join member m using (day, engineer_id)
  )
  select d.day::text as day, count(distinct f.engineer_id)::int as active_engineers,
    coalesce(sum(f.started), 0)::int as sessions, sum(f.tokens)::float8 as tokens,
    sum(f.credits)::float8 as credits, coalesce(sum(f.requests), 0)::float8 as requests,
    sum(f.cost_usd)::text as cost_usd, coalesce(sum(f.priced), 0)::float8 as priced_requests
  from app.rollup_day d left join facts f on f.day = d.day
  where d.day >= $1 and d.day < $2
  group by d.day order by d.day`;

type TrendRow = {
  day: string;
  active_engineers: number;
  sessions: number;
  tokens: number | null;
  credits: number | null;
  requests: number;
  cost_usd: string | null;
  priced_requests: number;
};

/**
 * Each route writes access_log for the people it covers when they are under
 * SMALL_POPULATION (docs/api.md), in the same transaction as the read.
 */
export function registerUsageReports(app: FastifyInstance, pool: pg.Pool, policy: AccessPolicy) {
  app.get<{ Params: { orgUnitId: string } }>('/org/:orgUnitId/overview', async (request, reply) => {
    const range = reportRange(request.query);
    const query = ExplainQuery.safeParse(request.query);
    if (!range || !query.success) return problem(reply, 400, ProblemDetail.OrgQuery);
    const caller = request.principal;
    const admin = caller.roles.includes(Role.PlatformAdmin);
    return withCaller(
      pool,
      caller,
      async (client) => {
        const params = [range.from, range.to, request.params.orgUnitId, caller.engineerId, admin];
        const scope = await orgScope(client, params, admin);
        if (!scope.ok) return problem(reply, scope.status, scope.detail);
        const { roster, unit } = scope;
        await recordSmallPopulations(policy, client, caller, AggregateRoute.OrgOverview, [roster]);
        const { rows } = await client.query<Usage>(
          `with member as (${orgMembership}), ${measurements}`,
          params,
        );
        const unpriced = await readUnpricedRequests(client, orgMembership, params);
        const lines = query.data.explain
          ? await readCostLines(client, orgMembership, params)
          : undefined;
        const explainFor = (harness?: string) =>
          lines &&
          mergeCostLines(
            harness === undefined ? lines : lines.filter((line) => line.harness === harness),
          );
        const harnesses = [...new Set(rows.map((row) => row.harness))].sort().flatMap((name) => {
          const harness = HarnessSchema.safeParse(name);
          if (!harness.success) return [];
          const usage = rows.filter((row) => row.harness === name);
          const requests = usage.reduce((n, row) => n + row.requests, 0);
          const measured = usage.reduce((n, row) => n + row.measured, 0);
          return [
            {
              harness: harness.data,
              activeEngineers: new Set(usage.map((row) => row.engineer)).size,
              sessions: usage.reduce((n, row) => n + row.sessions, 0),
              tokens: sum(usage, 'tokens'),
              tokenCoverage: requests ? measured / requests : 0,
              credits: sum(usage, 'credits'),
              cost: costTotal(
                costFacts(usage),
                unpriced.filter((slice) => slice.harness === name),
                explainFor(name),
              ),
            },
          ];
        });
        const { engineers, activeEngineers, subagentShare, cost } = summary(
          rows,
          roster.length,
          unpriced,
          explainFor(),
        );
        return api.OrgOverview.parse({
          orgUnit: unit,
          range,
          dataThrough: await dataThrough(client, range),
          engineers,
          activeEngineers,
          subagentShare,
          cost,
          harnesses,
          sessionsPerEngineer: distribution(roster, rows),
        });
      },
      { audited: true },
    );
  });

  app.get<{ Params: { orgUnitId: string } }>('/org/:orgUnitId/trend', async (request, reply) => {
    const range = reportRange(request.query);
    const query = ExplainQuery.safeParse(request.query);
    if (!range || !query.success) return problem(reply, 400, ProblemDetail.OrgQuery);
    const caller = request.principal;
    const admin = caller.roles.includes(Role.PlatformAdmin);
    return withCaller(
      pool,
      caller,
      async (client) => {
        const params = [range.from, range.to, request.params.orgUnitId, caller.engineerId, admin];
        const scope = await orgScope(client, params, admin);
        if (!scope.ok) return problem(reply, scope.status, scope.detail);
        await recordSmallPopulations(policy, client, caller, AggregateRoute.OrgTrend, [
          scope.roster,
        ]);
        const { rows } = await client.query<TrendRow>(orgTrend, params);
        const unpriced = await readUnpricedRequests(client, orgMembership, params);
        const lines = query.data.explain
          ? await readCostLines(client, orgMembership, params)
          : undefined;
        return api.OrgTrend.parse({
          orgUnit: scope.unit,
          range,
          dataThrough: await dataThrough(client, range),
          days: rows.map((row) => ({
            day: row.day,
            activeEngineers: row.active_engineers,
            sessions: row.sessions,
            tokens: row.tokens,
            credits: row.credits,
            cost: costTotal(
              [
                {
                  costUsd: row.cost_usd,
                  requests: row.requests,
                  pricedRequests: row.priced_requests,
                },
              ],
              unpriced.filter((slice) => slice.day === row.day),
              lines && mergeCostLines(lines.filter((line) => line.day === row.day)),
            ),
          })),
        });
      },
      { audited: true },
    );
  });

  app.get<{ Params: { managerId: string } }>(
    '/leaders/:managerId/rollup',
    async (request, reply) => {
      const range = reportRange(request.query);
      const query = depthQuery.safeParse(request.query);
      const explain = ExplainQuery.safeParse(request.query);
      if (!range || !query.success || !explain.success)
        return problem(reply, 400, ProblemDetail.LeaderQuery);
      const explainLines = async (client: pg.PoolClient, member: string, params: unknown[]) =>
        explain.data.explain
          ? mergeCostLines(await readCostLines(client, member, params))
          : undefined;
      const caller = request.principal;
      const admin = caller.roles.includes(Role.PlatformAdmin);
      const target = request.params.managerId;
      return withCaller(
        pool,
        caller,
        async (client) => {
          if (!(await reportPolicyReady(client)))
            return problem(reply, 503, ProblemDetail.ReportsUnavailable);
          const params = [range.from, range.to, target, caller.engineerId, admin];
          const roster = await client.query<{ engineer_id: string }>(
            `select distinct engineer_id from (${leaderMembership}) member`,
            params,
          );
          if (!admin && roster.rows.length === 0)
            return problem(reply, 403, ProblemDetail.LeaderOutOfScope);
          const manager = await client.query<{ id: string; name: string }>(
            'select employee_id as id, display_name as name from app.engineer where employee_id = $1',
            [target],
          );
          if (!manager.rows[0]) return problem(reply, 404, ProblemDetail.LeaderNotFound);
          const { rows } = await client.query<Usage>(
            `with member as (${leaderMembership}), ${measurements}`,
            params,
          );
          const teams = await client.query<{ id: string; name: string; days: string[] }>(
            `
        with recursive tree(id, day, depth, visited) as (
          select $3::text, d.day, 0, array[$3::text] from (${days}) d
          union all
          select edge.engineer_id, tree.day, tree.depth + 1, tree.visited || edge.engineer_id
          from tree join app.manager_edge edge on edge.manager_id = tree.id
          where tree.depth < $6 and not edge.engineer_id = any(tree.visited)
            and edge.valid_from <= tree.day and (edge.valid_to is null or edge.valid_to > tree.day)
        )
        select e.employee_id as id, e.display_name as name, array_agg(distinct tree.day::text) as days
        from tree join app.engineer e on e.employee_id = tree.id
        where depth > 0 and ($5 or $3 = $4 or app.reports_to($4, $3, tree.day))
          and exists (select 1 from app.manager_edge edge where edge.manager_id = tree.id
            and edge.valid_from <= tree.day and (edge.valid_to is null or edge.valid_to > tree.day))
        group by e.employee_id, e.display_name order by name, id`,
            [...params, query.data.depth],
          );
          const summaries = [];
          // A team under the floor shows its members even when the total does not.
          const populations = [roster.rows.map((row) => row.engineer_id)];
          for (const team of teams.rows) {
            const member = `${leaderMembership} and d.day = any($7::date[])
            and app.reports_to($6, e.employee_id, d.day)`;
            const perTeam = [...params, team.id, team.days];
            const members = await client.query<{ engineer_id: string }>(
              `select distinct engineer_id from (${member}) s`,
              perTeam,
            );
            populations.push(members.rows.map((row) => row.engineer_id));
            const usage = await client.query<Usage>(
              `with member as (${member}), ${measurements}`,
              perTeam,
            );
            summaries.push({
              managerId: team.id,
              managerName: team.name,
              ...summary(
                usage.rows,
                members.rows.length,
                await readUnpricedRequests(client, member, perTeam),
                await explainLines(client, member, perTeam),
              ),
            });
          }
          const { rows: chain } = await client.query<{ id: string; name: string }>(
            `
          with recursive chain(id, level, visited) as (
            select $1::text, 0, array[$1::text]
            where $4 or $3 = $1 or app.reports_to($3, $1, $2::date - 1)
            union all
            select edge.manager_id, chain.level + 1, chain.visited || edge.manager_id
            from chain join app.manager_edge edge on edge.engineer_id = chain.id
            where edge.valid_from < $2 and (edge.valid_to is null or edge.valid_to >= $2)
              and not edge.manager_id = any(chain.visited)
          )
          select e.employee_id as id, e.display_name as name from chain
          join app.engineer e on e.employee_id = chain.id where level > 0 order by level desc
        `,
            [target, range.to, caller.engineerId, admin],
          );
          const { rows: directReports } = await client.query<api.ReportSummary>(
            directReportsQuery,
            [...params, caller.roles.join(','), HarnessSchema.options],
          );
          // Naming a person with their signals is a view of that person, so
          // each listed report is logged too, as the engineer page is.
          await recordSmallPopulations(
            policy,
            client,
            caller,
            AggregateRoute.LeaderRollup,
            populations,
            directReports.map((report) => report.engineerId),
          );
          return api.LeaderRollup.parse({
            manager: manager.rows[0],
            depth: query.data.depth,
            range,
            dataThrough: await dataThrough(client, range),
            chain,
            teams: summaries,
            total: summary(
              rows,
              roster.rows.length,
              await readUnpricedRequests(client, leaderMembership, params),
              await explainLines(client, leaderMembership, params),
            ),
            directReports,
          });
        },
        { audited: true },
      );
    },
  );
}
