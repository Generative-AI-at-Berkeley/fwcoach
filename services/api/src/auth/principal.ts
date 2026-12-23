import type { FastifyRequest } from 'fastify';
import type pg from 'pg';

export const Role = {
  Engineer: 'engineer',
  /** Has at least one direct report today. Derived, never assigned. */
  Manager: 'manager',
  PlatformAdmin: 'platform_admin',
} as const;
export type Role = (typeof Role)[keyof typeof Role];

export interface Principal {
  engineerId: string;
  roles: Role[];
}

/** Who the request is from, before roles are worked out. */
interface Identity {
  engineerId: string;
  platformAdmin: boolean;
}

/**
 * Why a caller with a valid token is still refused. The v1 hook answers
 * each with 403 and what to fix, where no identity at all gets 401.
 */
export const Refusal = {
  /** The directory marks them as having left (engineer.departed_at). */
  Departed: 'departed',
  /** Matched only by the email claim, which the IdP did not mark verified. */
  EmailNotVerified: 'email_not_verified',
} as const;
export type Refusal = (typeof Refusal)[keyof typeof Refusal];

export interface Refused {
  refused: Refusal;
}

/**
 * One per auth mode (ADR 0011). Returns null when the request carries no
 * usable identity, which the v1 hook answers with 401, or a refusal for a
 * known person who may not sign in.
 */
export type IdentityResolver = (request: FastifyRequest) => Promise<Identity | Refused | null>;

/**
 * local: reads `X-Dev-Engineer: <employee id>`, and `X-Dev-Roles: platform_admin`
 * to act as an admin. Dev, test and the local demo only (see config.ts).
 * `manager` cannot be claimed by header: it is derived from manager_edge,
 * same as with OIDC.
 */
export const localIdentity: IdentityResolver = (request) => {
  const engineerId = request.headers['x-dev-engineer'];
  if (typeof engineerId !== 'string' || engineerId === '') return Promise.resolve(null);

  const rawRoles = request.headers['x-dev-roles'];
  const claimed = typeof rawRoles === 'string' ? rawRoles.split(',').map((r) => r.trim()) : [];
  return Promise.resolve({ engineerId, platformAdmin: claimed.includes(Role.PlatformAdmin) });
};

/**
 * Resolves who is calling and their roles. `manager` comes from manager_edge
 * as of today in every mode. It is a label for the dashboard: access to a
 * person is decided by app.can_view on the date viewed, never by this role.
 */
export async function resolvePrincipal(
  resolve: IdentityResolver,
  pool: pg.Pool,
  request: FastifyRequest,
): Promise<Principal | Refused | null> {
  const identity = await resolve(request);
  if (identity === null || 'refused' in identity) return identity;

  const roles: Role[] = [Role.Engineer];
  if (identity.platformAdmin) roles.push(Role.PlatformAdmin);
  if (await hasReports(pool, identity.engineerId)) roles.push(Role.Manager);
  return { engineerId: identity.engineerId, roles };
}

async function hasReports(pool: pg.Pool, engineerId: string): Promise<boolean> {
  const { rows } = await pool.query<{ has_reports: boolean }>(
    `select exists (
       select from app.manager_edge
        where manager_id = $1
          and valid_from <= (now() at time zone 'UTC')::date
          and (valid_to is null or valid_to > (now() at time zone 'UTC')::date)
     ) as has_reports`,
    [engineerId],
  );
  return rows[0]?.has_reports === true;
}
