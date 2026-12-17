import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import type pg from 'pg';

import type { OidcConfig } from '../config.js';
import type { IdentityResolver } from './principal.js';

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

    const engineerId = await findEngineer(pool, claims);
    if (engineerId === null) {
      request.log.warn('bearer token is valid but matches nobody in the directory');
      return null;
    }
    return {
      engineerId,
      platformAdmin: groups(claims, config.groupsClaim).includes(config.adminGroup),
    };
  };
}

/**
 * The one place a token becomes an engineer. `sub` matches
 * engineer.sso_subject. A directory export may lack SSO subjects, so a
 * person whose row has none is matched by work email. Change this function
 * when Freshworks confirms which claim the directory carries.
 */
async function findEngineer(pool: pg.Pool, claims: JWTPayload): Promise<string | null> {
  const email = typeof claims['email'] === 'string' ? claims['email'].toLowerCase() : null;
  const { rows } = await pool.query<{ employee_id: string }>(
    `select employee_id
       from app.engineer
      where departed_at is null
        and (sso_subject = $1 or (sso_subject is null and lower(work_email) = $2))
      order by (sso_subject = $1) desc nulls last
      limit 1`,
    [claims.sub, email],
  );
  return rows[0]?.employee_id ?? null;
}

/** IdPs send groups as a list or as one string. Anything else counts as no groups. */
function groups(claims: JWTPayload, claim: string): string[] {
  const value = claims[claim];
  if (typeof value === 'string') return [value];
  return Array.isArray(value) ? value.filter((g): g is string => typeof g === 'string') : [];
}
