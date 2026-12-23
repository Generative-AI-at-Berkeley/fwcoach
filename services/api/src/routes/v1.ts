import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';

import { sqlAccessPolicy } from '../access/policy.js';
import type { IdentityResolver, Principal } from '../auth/principal.js';
import { Refusal, resolvePrincipal } from '../auth/principal.js';
import type { HttpLimits } from '../config.js';
import { problem, ProblemDetail } from '../problem.js';
import { registerAccessLog } from './access-log.js';
import { registerEngineerDetail } from './engineers.js';
import { registerFleetHealth } from './fleet-health.js';
import { registerMyData } from './me.js';
import { registerPracticeHealth } from './practice-health.js';
import { registerSkillAdoption } from './skill-adoption.js';
import { registerUsageReports } from './usage-reports.js';

/** What a signed-in caller who is refused is told, and what to do about it. */
const REFUSED: Record<Refusal, string> = {
  [Refusal.Departed]:
    'Sign-in refused: the directory lists you as having left the company. If you still work here, ask for the next roster export to include you.',
  [Refusal.EmailNotVerified]:
    'Sign-in refused: the directory has no SSO subject for you, and your token does not set email_verified to true. Verify your email with your identity provider, or ask for your SSO subject to be added to the roster export.',
};

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the v1 auth hook. Every route under /v1 can rely on it. */
    principal: Principal;
  }
}

/**
 * The query API from spec 7.5. Ingestion is not here: it goes through the
 * Freshworks pipeline (ADR 0002). Keep docs/api.md in step with this file.
 *
 * Registered with `{ prefix: '/v1' }`. Fastify scopes the hook to this plugin,
 * so it runs for every route the router matches here, whatever the raw URL
 * looked like. Never gate auth on `request.url` string checks: the router
 * decodes paths, the string check does not.
 */
export interface V1Options {
  pool: pg.Pool;
  identity: IdentityResolver;
  limits: HttpLimits;
}

export function v1(config: V1Options) {
  return async function plugin(app: FastifyInstance): Promise<void> {
    app.decorateRequest('principal');
    app.addHook('onRequest', async (request, reply) => {
      const principal = await resolvePrincipal(config.identity, config.pool, request);
      if (principal === null) {
        await problem(reply, 401, ProblemDetail.NotSignedIn);
        return;
      }
      if ('refused' in principal) {
        await problem(reply, 403, REFUSED[principal.refused]);
        return;
      }
      request.principal = principal;
    });

    // Per caller, not per IP: every browser reaches the API through the
    // dashboard's server, so they all share one address. Registered after the
    // auth hook, so the key is always a resolved principal.
    await app.register(rateLimit, {
      max: config.limits.rateLimitMax,
      timeWindow: config.limits.rateLimitWindowMs,
      keyGenerator: (request) => request.principal.engineerId,
    });

    registerMyData(app, config.pool);
    registerEngineerDetail(app, config.pool, sqlAccessPolicy);
    registerAccessLog(app, config.pool);
    registerUsageReports(app, config.pool, sqlAccessPolicy);
    registerSkillAdoption(app, config.pool, sqlAccessPolicy);
    registerPracticeHealth(app, config.pool, sqlAccessPolicy);
    registerFleetHealth(app, config.pool);
  };
}
