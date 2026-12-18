import { HarnessSchema, type api } from '@fwcoach/contracts';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';

import type { AccessPolicy } from '../access/policy.js';
import type { Principal } from '../auth/principal.js';
import { withCaller } from '../db.js';
import { findPerson, managementChain } from '../directory/people.js';
import { problem } from '../problem.js';
import { lastDay, parseRange, RANGE_PROBLEM, type DayRange } from './query.js';

/** What access_log records for this route: the template, never the ID or query. */
export const ENGINEER_ROUTE = '/v1/engineers/{engineerId}';

const KNOWN_HARNESSES = HarnessSchema.options;
const Params = z.object({ engineerId: z.string().min(1).max(200) });

const View = { Forbidden: 'forbidden', NotFound: 'not_found' } as const;
type View = (typeof View)[keyof typeof View];

/**
 * `GET /v1/engineers/{engineerId}`: one person's page. Allowed for the
 * engineer, their management chain and platform admins (spec 7.5).
 *
 * Access is judged as of the last day of the range, so after a reorg the old
 * manager can still open ranges that end before it, and the new manager
 * cannot. Rows inside the range are then filtered by their own date with the
 * same rule, so a range that spans a reorg never shows the new manager the
 * days before it.
 *
 * The check, the read and the access_log row share one transaction. A 403 or
 * 404 records nothing.
 */
export function registerEngineerDetail(
  app: FastifyInstance,
  pool: pg.Pool,
  policy: AccessPolicy,
): void {
  app.get('/engineers/:engineerId', async (request, reply) => {
    const params = Params.safeParse(request.params);
    if (!params.success) return problem(reply, 400, 'Invalid engineer ID.');
    const range = parseRange(request.query);
    if (range === null) return problem(reply, 400, RANGE_PROBLEM);

    const { principal } = request;
    const { engineerId } = params.data;
    const view = await withCaller(pool, principal, async (client) => {
      if (!(await policy.canViewEngineer(client, principal, engineerId, lastDay(range)))) {
        return View.Forbidden;
      }
      const detail = await engineerDetail(client, principal, engineerId, range);
      if (detail === null) return View.NotFound;
      await policy.recordView(client, principal, engineerId, ENGINEER_ROUTE);
      return detail;
    });

    // Someone with no access gets the same answer whether or not the ID
    // exists, so the route cannot be used to test for people.
    if (view === View.Forbidden) {
      return problem(
        reply,
        403,
        'You cannot view this engineer for these dates. You can view yourself, and people who reported to you on the last day of the range.',
      );
    }
    if (view === View.NotFound) {
      return problem(reply, 404, 'No engineer has that ID. Check the link.');
    }
    return view;
  });
}

async function engineerDetail(
  client: pg.PoolClient,
  principal: Principal,
  engineerId: string,
  range: DayRange,
): Promise<api.EngineerDetail | null> {
  const engineer = await findPerson(client, engineerId);
  if (engineer === null) return null;

  // app.event is not under app.protect() yet (docs/data-model.md), so the
  // row-date rule is applied here with the same SQL function RLS would use.
  const harnesses = await client.query<api.EngineerDetail['harnesses'][number]>(
    `select harness,
            count(distinct (occurred_at at time zone 'UTC')::date)::int as "activeDays"
       from app.event
      where engineer_id = $1
        and occurred_at >= $2::date::timestamp at time zone 'UTC'
        and occurred_at < $3::date::timestamp at time zone 'UTC'
        and harness = any($4::text[])
        and app.can_view($5, $6, engineer_id, (occurred_at at time zone 'UTC')::date)
      group by harness
      order by harness`,
    [
      engineerId,
      range.from,
      range.to,
      KNOWN_HARNESSES,
      principal.engineerId,
      principal.roles.join(','),
    ],
  );

  // Under row-level security: only days the caller may see for this person.
  // Installed means on the last such day in the range that has a snapshot.
  const skills = await client.query<api.EngineerDetail['skillsInstalled'][number]>(
    `with latest as (
       select max(day) as day from app.skill_install_daily
        where engineer_id = $1 and day >= $2::date and day < $3::date
     ), used as (
       select harness, skill_id, sum(invocations) as invocations
         from app.skill_usage_fact
        where engineer_id = $1 and day >= $2::date and day < $3::date
        group by harness, skill_id
     )
     select i.skill_id as "skillId", dim.name, coalesce(used.invocations, 0)::int as invocations
       from app.skill_install_daily i
       join latest on i.day = latest.day
       join app.skill_dim dim using (harness, skill_id)
       left join used using (harness, skill_id)
      where i.engineer_id = $1
      order by dim.name, i.skill_id`,
    [engineerId, range.from, range.to],
  );

  // Row-level security limits a manager to their own subtree, so the
  // department's share comes from app.department_skill_share, which returns
  // shares only and suppresses small groups. Skills installed here are left
  // out on the same snapshot day as skillsInstalled. Ordered by skill
  // popularity, never by person.
  const suggested = await client.query<api.EngineerDetail['suggestedSkills'][number]>(
    `with latest as (
       select max(day) as day from app.skill_install_daily
        where engineer_id = $1 and day >= $2::date and day < $3::date
     )
     select s.skill_id as "skillId", s.name, s.department_active_share as "departmentActiveShare"
       from app.department_skill_share($1, $2::date, $3::date) s
      where not exists (
        select from app.skill_install_daily i join latest on i.day = latest.day
         where i.engineer_id = $1 and i.skill_id = s.skill_id
      )
      order by s.department_active_share desc, s.name, s.skill_id`,
    [engineerId, range.from, range.to],
  );

  return {
    engineer,
    chain: await managementChain(client, engineerId, lastDay(range).toISOString().slice(0, 10)),
    range,
    harnesses: harnesses.rows,
    skillsInstalled: skills.rows,
    suggestedSkills: suggested.rows,
  };
}
