import { api } from '@fwcoach/contracts';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';

import type { AccessPolicy } from '../access/policy.js';
import { AggregateRoute, recordSmallPopulations } from '../access/small-population.js';
import { Role } from '../auth/principal.js';
import { withCaller } from '../db.js';
import { problem } from '../problem.js';
import { type ReportRange, reportPolicyReady, reportRange } from './report-scope.js';

interface RuleRow {
  rule_id: string;
  name: string;
  description: string;
  guidance: string;
  severity: string;
}
interface FindingRow {
  rule_id: string;
  engineer: string;
  day: string;
  findings: number;
  department: string;
  department_name: string;
}

const findingsQuery = `
  select f.rule_id, f.engineer_id as engineer, f.day::text, f.findings::float8 as findings,
    e.department_id as department, org.name as department_name
  from app.antipattern_finding f
  join app.engineer e on e.employee_id = f.engineer_id
  join app.org_unit org on org.id = e.department_id
  where f.day >= $1 and f.day <= $2 and ($4 or app.reports_to($3, f.engineer_id, f.day))`;

// Only evaluated days: an engineer active on a day nothing checked could not have a finding.
const activeQuery = `
  select count(distinct engineer_id)::int as count from app.session_activity_daily
  where day >= $1 and day <= $2 and ($4 or app.reports_to($3, engineer_id, day))
    and day in (select day from app.practice_evaluated_day)`;

/**
 * Last day in the range the rollup evaluated the rules for. A day rolled up
 * before the rules existed has no findings because nothing checked it.
 */
async function evaluatedThrough(client: pg.PoolClient, range: ReportRange) {
  const { rows } = await client.query<{ day: string | null }>(
    'select max(day)::text as day from app.practice_evaluated_day where day >= $1 and day < $2',
    [range.from, range.to],
  );
  return rows[0]?.day ?? null;
}

/** Distinct engineers per day, oldest day first. */
function engineersPerDay(rows: readonly FindingRow[]): { day: string; engineers: number }[] {
  const days = new Map<string, Set<string>>();
  for (const row of rows) days.set(row.day, (days.get(row.day) ?? new Set()).add(row.engineer));
  return [...days]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, engineers]) => ({ day, engineers: engineers.size }));
}

function ruleRows(rules: readonly RuleRow[], findings: readonly FindingRow[]): api.PracticeRule[] {
  return rules.map((rule) => {
    const own = findings.filter((row) => row.rule_id === rule.rule_id);
    const departments = new Map<string, { name: string; engineers: Set<string> }>();
    for (const row of own) {
      const department = departments.get(row.department) ?? {
        name: row.department_name,
        engineers: new Set<string>(),
      };
      department.engineers.add(row.engineer);
      departments.set(row.department, department);
    }
    return {
      ruleId: rule.rule_id,
      name: rule.name,
      description: rule.description,
      guidance: rule.guidance,
      severity: api.FindingSeveritySchema.parse(rule.severity),
      engineers: new Set(own.map((row) => row.engineer)).size,
      findings: own.reduce((n, row) => n + row.findings, 0),
      trend: engineersPerDay(own),
      // By name, never by how many engineers tripped the rule there.
      departments: [...departments]
        .map(([orgUnitId, department]) => ({
          orgUnitId,
          name: department.name,
          engineers: department.engineers.size,
        }))
        .sort((a, b) => a.name.localeCompare(b.name) || a.orgUnitId.localeCompare(b.orgUnitId)),
    };
  });
}

/**
 * `GET /v1/practice/health?from=&to=`. Counts engineers per practice rule in
 * the caller's scope and never names them. Managers see their subtree as it
 * was each day, admins everyone.
 */
export function registerPracticeHealth(app: FastifyInstance, pool: pg.Pool, policy: AccessPolicy) {
  app.get('/practice/health', async (request, reply) => {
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
          select has_table_privilege('app.practice_rule', 'select')
            and has_table_privilege('app.antipattern_finding', 'select')
            and has_table_privilege('app.practice_evaluated_day', 'select')
            and row_security_active('app.antipattern_finding') as ready`);
        if (!privileges[0]?.ready)
          return problem(reply, 503, 'Practice health access is unavailable.');
        const { rows: rules } = await client.query<RuleRow>(
          'select rule_id, name, description, guidance, severity from app.practice_rule order by name, rule_id',
        );
        // With no rules, every count below would be a zero that means "not
        // evaluated", which the dashboard would show as healthy.
        if (rules.length === 0) {
          return problem(
            reply,
            503,
            'No practice rules are installed, so nothing has been evaluated. Add the rule catalog to app.practice_rule.',
            api.ProblemType.RuleCatalogMissing,
          );
        }
        const through = await evaluatedThrough(client, range);
        const { rows: roster } = await client.query<{ employee_id: string }>(
          `select employee_id from app.engineer
           where $4 or exists (
             select from (select day from app.rollup_day where day between $2 and $3
               union select $2::date) d where app.reports_to($1, employee_id, d.day))`,
          [principal.engineerId, range.from, through ?? range.from, admin],
        );
        const engineersInScope = roster.length;
        if (!admin && engineersInScope === 0) {
          const { rows } = await client.query<{ allowed: boolean }>(
            `select exists(select 1 from app.manager_edge where manager_id = $1
               and valid_from < $3 and (valid_to is null or valid_to > $2)) as allowed`,
            [principal.engineerId, range.from, range.to],
          );
          if (!rows[0]?.allowed) return problem(reply, 403, 'No authorized reports in this scope.');
        }
        await recordSmallPopulations(policy, client, principal, AggregateRoute.PracticeHealth, [
          roster.map((row) => row.employee_id),
        ]);
        const scope = [range.from, through, principal.engineerId, admin];
        const findings = through ? (await client.query<FindingRow>(findingsQuery, scope)).rows : [];
        const active = through
          ? (await client.query<{ count: number }>(activeQuery, scope)).rows
          : [];
        const critical = new Set(
          rules
            .filter((rule) => rule.severity === api.FindingSeverity.Critical)
            .map((rule) => rule.rule_id),
        );
        return api.PracticeHealth.parse({
          range,
          dataThrough: through,
          totals: {
            engineersInScope,
            // Not evaluated is unknown, not zero.
            activeEngineers: through ? (active[0]?.count ?? 0) : null,
            engineersWithFindings: through
              ? new Set(findings.map((row) => row.engineer)).size
              : null,
            engineersWithCritical: through
              ? new Set(
                  findings.filter((row) => critical.has(row.rule_id)).map((row) => row.engineer),
                ).size
              : null,
            trend: engineersPerDay(findings).map(({ day, engineers }) => ({
              day,
              engineersWithFindings: engineers,
            })),
          },
          // No evaluated day in the range: no rule was checked, so none is listed.
          rules: through ? ruleRows(rules, findings) : [],
        });
      },
      { audited: true },
    );
  });
}
