import { api, HarnessSchema } from '@fwcoach/contracts';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';

import type { AccessPolicy } from '../access/policy.js';
import { AggregateRoute, recordSmallPopulations } from '../access/small-population.js';
import { Role } from '../auth/principal.js';
import { withCaller } from '../db.js';
import { problem } from '../problem.js';
import { dataThrough, reportPolicyReady, reportRange } from './report-scope.js';

type Skill = { harness: string; skill_id: string; name: string; engineer: string };
type Use = Skill & {
  day: string;
  invocations: number;
  department: string;
  department_name: string;
  latency: number | null;
};

const installedQuery = `
  select state.harness, state.skill_id, dim.name, state.engineer_id as engineer
  from app.skill_install_daily state join app.skill_dim dim using (harness, skill_id)
  where state.day = $1 and ($3 or app.reports_to($2, state.engineer_id, $1))`;

const usedQuery = `
  select u.harness, u.skill_id, dim.name, u.engineer_id as engineer, u.day::text,
    u.invocations::float8, e.department_id as department, org.name as department_name,
    case when first_used.day >= first_seen.day then first_used.day - first_seen.day end as latency
  from app.skill_usage_fact u
  join app.skill_dim dim using (harness, skill_id)
  join app.engineer e on e.employee_id = u.engineer_id
  join app.org_unit org on org.id = e.department_id
  cross join lateral (
    select min(past.day) as day from app.skill_usage_fact past
    where past.engineer_id = u.engineer_id and past.harness = u.harness
      and past.skill_id = u.skill_id and past.day <= u.day
  ) first_used
  cross join lateral (
    select min(observed.day) as day from (
      select prior.day from app.skill_inventory_snapshot prior
      cross join lateral jsonb_array_elements(prior.skills) seen
      where prior.engineer_id = u.engineer_id and prior.harness = u.harness
        and seen->>'id' = u.skill_id
      union all
      select day from app.skill_first_observed first
      where first.engineer_id = u.engineer_id and first.harness = u.harness
        and first.skill_id = u.skill_id
    ) observed where observed.day <= u.day
  ) first_seen
  where u.day >= $1 and u.day <= $2 and ($4 or app.reports_to($3, u.engineer_id, u.day))`;

function trend(rows: Use[]) {
  const days = new Map<string, Set<string>>();
  for (const row of rows) {
    const set = days.get(row.day) ?? new Set<string>();
    set.add(row.engineer);
    days.set(row.day, set);
  }
  return [...days.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, set]) => ({ day, activeEngineers: set.size }));
}

function median(values: number[]) {
  const sorted = values.sort((a, b) => a - b);
  const lower = sorted[Math.floor((sorted.length - 1) / 2)];
  const upper = sorted[Math.floor(sorted.length / 2)];
  return lower === undefined || upper === undefined ? null : (lower + upper) / 2;
}

function skillRows(installed: Skill[], used: Use[]) {
  const cohorts = new Map<string, { skill: Skill; installed: Set<string>; history: Use[] }>();
  function cohort(skill: Skill) {
    const key = JSON.stringify([skill.harness, skill.skill_id]);
    const existing = cohorts.get(key);
    if (existing) return existing;
    const next = { skill, installed: new Set<string>(), history: [] as Use[] };
    cohorts.set(key, next);
    return next;
  }
  for (const skill of installed) cohort(skill).installed.add(skill.engineer);
  for (const use of used) cohort(use).history.push(use);
  return [...cohorts.values()]
    .flatMap(({ skill, installed: current, history }) => {
      const harness = HarnessSchema.safeParse(skill.harness);
      if (!harness.success) return [];
      const departments = new Map<string, { name: string; engineers: Set<string> }>();
      const latency = new Map<string, number>();
      for (const use of history) {
        const dept = departments.get(use.department) ?? {
          name: use.department_name,
          engineers: new Set(),
        };
        dept.engineers.add(use.engineer);
        departments.set(use.department, dept);
        if (use.latency !== null)
          latency.set(use.engineer, Math.min(use.latency, latency.get(use.engineer) ?? Infinity));
      }
      return [
        {
          skillId: skill.skill_id,
          name: skill.name,
          harness: harness.data,
          installedEngineers: current.size,
          activeEngineers: new Set(
            history.filter((use) => current.has(use.engineer)).map((use) => use.engineer),
          ).size,
          invocations: history.reduce((n, use) => n + use.invocations, 0),
          medianDaysToFirstUse: median([...latency.values()]),
          trend: trend(history),
          departments: [...departments].map(([orgUnitId, dept]) => ({
            orgUnitId,
            name: dept.name,
            activeEngineers: dept.engineers.size,
          })),
        },
      ];
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.skillId.localeCompare(b.skillId));
}

export function registerSkillAdoption(app: FastifyInstance, pool: pg.Pool, policy: AccessPolicy) {
  app.get('/skills/adoption', async (request, reply) => {
    const range = reportRange(request.query);
    if (!range) return problem(reply, 400, 'Provide a valid UTC from and to range.');
    const principal = request.principal;
    const admin = principal.roles.includes(Role.PlatformAdmin);
    return withCaller(
      pool,
      principal,
      async (client) => {
        if (!(await reportPolicyReady(client)))
          return problem(reply, 503, 'Rollup access is unavailable.');
        const { rows: privileges } = await client.query<{ ready: boolean }>(`
        select has_table_privilege('app.skill_dim', 'select')
        and row_security_active('app.skill_inventory_snapshot')
        and has_table_privilege('app.skill_inventory_snapshot', 'select')
        and row_security_active('app.skill_usage_fact')
        and row_security_active('app.skill_install_daily')
        and has_table_privilege('app.skill_install_daily', 'select')
        and row_security_active('app.skill_first_observed')
        and has_table_privilege('app.skill_first_observed', 'select')
        and has_table_privilege('app.skill_usage_fact', 'select') as ready`);
        if (!privileges[0]?.ready)
          return problem(reply, 503, 'Skill adoption access is unavailable.');
        const through = await dataThrough(client, range);
        const { rows: roster } = await client.query<{ employee_id: string }>(
          `
        select employee_id from app.engineer
        where $4 or exists (
          select from (select day from app.rollup_day where day between $2 and $3
            union select $2::date) d where app.reports_to($1, employee_id, d.day)
        )`,
          [principal.engineerId, range.from, through ?? range.from, admin],
        );
        const engineersInScope = roster.length;
        if (!admin && engineersInScope === 0) {
          const { rows } = await client.query<{ allowed: boolean }>(
            `
          select exists(select 1 from app.manager_edge where manager_id = $1
            and valid_from < $3 and (valid_to is null or valid_to > $2)) as allowed
        `,
            [principal.engineerId, range.from, range.to],
          );
          if (!rows[0]?.allowed) return problem(reply, 403, 'No authorized reports in this scope.');
        }
        await recordSmallPopulations(policy, client, principal, AggregateRoute.SkillAdoption, [
          roster.map((row) => row.employee_id),
        ]);
        const installed = through
          ? (await client.query<Skill>(installedQuery, [through, principal.engineerId, admin])).rows
          : [];
        const used = through
          ? (await client.query<Use>(usedQuery, [range.from, through, principal.engineerId, admin]))
              .rows
          : [];
        const lastWeek = through
          ? new Date(Date.parse(through) - 6 * 86_400_000).toISOString().slice(0, 10)
          : '';
        return api.SkillAdoption.parse({
          range,
          dataThrough: through,
          skills: skillRows(installed, used),
          totals: {
            engineersInScope,
            engineersWithSkills: new Set(installed.map((row) => row.engineer)).size,
            engineersUsingSkills: new Set(used.map((row) => row.engineer)).size,
            engineersUsingLast7Days: new Set(
              used.filter((row) => row.day >= lastWeek).map((row) => row.engineer),
            ).size,
            trend: trend(used).map(({ day, activeEngineers }) => ({
              day,
              engineersUsingSkills: activeEngineers,
            })),
          },
        });
      },
      { audited: true },
    );
  });
}
