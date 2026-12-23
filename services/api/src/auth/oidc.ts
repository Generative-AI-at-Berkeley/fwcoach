import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import type pg from 'pg';

import type { OidcConfig } from '../config.js';
import { Refusal, type IdentityResolver, type Refused } from './principal.js';

/**
 * Signature algorithms a corporate IdP signs with. Listed so a token signed
 * with a shared secret (HS256) is refused even if a key happens to fit.
 */
const ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
];

const BEARER = /^Bearer +([^ ]+)$/i;

/**
 * oidc: verifies the bearer token against the IdP's published keys, checks
 * issuer, audience and expiry, then maps the token to a directory row.
 * `platform_admin` comes from a group claim named in config. A token that
 * fails any check, or whose person is not in the directory, is no identity.
 *
 * `keys` is a parameter so tests can verify against a local key set. The
 * default fetches and caches the IdP's JWKS.
 */
export function oidcIdentity(
  config: OidcConfig,
  pool: pg.Pool,
  keys: JWTVerifyGetKey = createRemoteJWKSet(new URL(config.jwksUrl)),
): IdentityResolver {
  return async (request) => {
    const token = BEARER.exec(request.headers.authorization ?? '')?.[1];
    if (token === undefined) return null;

    let claims: JWTPayload;
    try {
      const verified = await jwtVerify(token, keys, {
        issuer: config.issuer,
        audience: config.audience,
        algorithms: ALGORITHMS,
        requiredClaims: ['sub', 'exp'],
      });
      claims = verified.payload;
    } catch (error) {
      if (!(error instanceof errors.JOSEError)) throw error;
      // The code says why (expired, wrong audience, bad signature, JWKS
      // unreachable). Never the token or its claims.
      request.log.warn({ reason: error.code }, 'bearer token refused');
      return null;
    }

    const match = await findEngineer(pool, claims);
    if (match === null) {
      request.log.warn('bearer token is valid but matches nobody in the directory');
      return null;
    }
    if ('refused' in match) {
      request.log.warn({ reason: match.refused }, 'bearer token is valid but sign-in is refused');
      return match;
    }
    return {
      engineerId: match.engineerId,
      platformAdmin: groups(claims, config.groupsClaim).includes(config.adminGroup),
    };
  };
}

/**
 * The one place a token becomes an engineer. `sub` matches
 * engineer.sso_subject. A directory export may lack SSO subjects, so a
 * person whose row has none is matched by work email, but only when the IdP
 * says the email is verified: an unverified email could be anyone's. A
 * person the directory marks as departed is refused. Change this function
 * when Freshworks confirms which claim the directory carries.
 */
async function findEngineer(
  pool: pg.Pool,
  claims: JWTPayload,
): Promise<{ engineerId: string } | Refused | null> {
  const email = typeof claims['email'] === 'string' ? claims['email'].toLowerCase() : null;
  const { rows } = await pool.query<{
    employee_id: string;
    by_subject: boolean;
    departed: boolean;
  }>(
    `select employee_id, sso_subject is not null as by_subject, departed_at is not null as departed
       from app.engineer
      where sso_subject = $1 or (sso_subject is null and lower(work_email) = $2)
      order by (sso_subject = $1) desc nulls last
      limit 1`,
    [claims.sub, email],
  );
  const row = rows[0];
  if (row === undefined) return null;
  // Checked before departure, so an unverified email cannot learn who left.
  if (!row.by_subject && claims['email_verified'] !== true) {
    return { refused: Refusal.EmailNotVerified };
  }
  if (row.departed) return { refused: Refusal.Departed };
  return { engineerId: row.employee_id };
}

/** IdPs send groups as a list or as one string. Anything else counts as no groups. */
function groups(claims: JWTPayload, claim: string): string[] {
  const value = claims[claim];
  if (typeof value === 'string') return [value];
  return Array.isArray(value) ? value.filter((g): g is string => typeof g === 'string') : [];
}
