import type pg from 'pg';

import type { Principal } from '../auth/principal.js';
import type { AccessPolicy } from './policy.js';

/**
 * Below this many people, an aggregate effectively shows each of them, so it
 * counts as a view of each one. The same floor as the department skill share
 * (db/migrations/20261218000000_department_skill_share.sql).
 */
const SMALL_POPULATION = 5;

/** What access_log records for an aggregate route: the template, never the ID or query. */
export const AggregateRoute = {
  OrgOverview: '/v1/org/{orgUnitId}/overview',
  OrgTrend: '/v1/org/{orgUnitId}/trend',
  LeaderRollup: '/v1/leaders/{managerId}/rollup',
  SkillAdoption: '/v1/skills/adoption',
  PracticeHealth: '/v1/practice/health',
} as const;
export type AggregateRoute = (typeof AggregateRoute)[keyof typeof AggregateRoute];

/**
 * Writes one access_log row per person in each population under
 * SMALL_POPULATION, once per person however many of the response's groups
 * they are in. `named` are people the response lists by name, such as a
 * leader's direct reports: each is a view whatever the population size.
 * Call it with the client from `withCaller`, after the route's access check
 * passed, so the rows commit with the read or not at all.
 */
export async function recordSmallPopulations(
  policy: AccessPolicy,
  client: pg.PoolClient,
  principal: Principal,
  route: AggregateRoute,
  populations: readonly (readonly string[])[],
  named: readonly string[] = [],
): Promise<void> {
  const viewed = new Set<string>(named);
  for (const population of populations) {
    const people = new Set(population);
    if (people.size >= SMALL_POPULATION) continue;
    for (const person of people) viewed.add(person);
  }
  for (const person of [...viewed].sort()) {
    await policy.recordView(client, principal, person, route);
  }
}
