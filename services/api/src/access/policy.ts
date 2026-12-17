import type pg from 'pg';

import type { Principal } from '../auth/principal.js';

/**
 * Who may see an individual's data (spec 7.5, 8). Enforced twice: here, and
 * in Postgres row-level security, so a missed check in a route still cannot
 * leak rows.
 *
 *   - the engineer themselves
 *   - anyone above them in the management chain as of `asOf`, read from
 *     manager_edge (effective-dated, so a reorg does not rewrite history)
 *   - platform administrators
 *
 * Never lateral, never org-wide. Both methods take the client from
 * `withCaller` (db.ts), so the check, the read and the access_log row all
 * happen in one transaction.
 */
export interface AccessPolicy {
  canViewEngineer(
    client: pg.PoolClient,
    principal: Principal,
    engineerId: string,
    asOf: Date,
  ): Promise<boolean>;
  recordView(
    client: pg.PoolClient,
    principal: Principal,
    engineerId: string,
    route: string,
  ): Promise<void>;
}

/**
 * The rule itself is app.can_view in Postgres, the same function the
 * row-level security policies call, so this check and that one cannot
 * disagree. Nothing here restates it.
 */
export const sqlAccessPolicy: AccessPolicy = {
  async canViewEngineer(client, principal, engineerId, asOf) {
    const { rows } = await client.query<{ allowed: boolean }>(
      'select app.can_view($1, $2, $3, $4::date) as allowed',
      [principal.engineerId, principal.roles.join(','), engineerId, utcDay(asOf)],
    );
    return rows[0]?.allowed === true;
  },

  async recordView(client, principal, engineerId, route) {
    await client.query(
      'insert into app.access_log (viewer_id, subject_id, route) values ($1, $2, $3)',
      [principal.engineerId, engineerId, route],
    );
  },
};

/** node-postgres would send a Date in the machine's time zone. The rule works in UTC days. */
function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}
