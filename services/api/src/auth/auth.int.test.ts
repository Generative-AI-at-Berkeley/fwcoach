import { seedOrg, unseedOrg, type OrgRows, type SyntheticPerson } from '@fwcoach/testkit';
import type { FastifyRequest } from 'fastify';
import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  SignJWT,
  type CryptoKey,
  type JWTVerifyGetKey,
} from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { AuthMode, OidcConfig } from '../config.js';
import { createPool } from '../db.js';
import { oidcIdentity } from './oidc.js';
import { localIdentity, Refusal, resolvePrincipal, Role } from './principal.js';

/**
 * OIDC against a local test issuer: a key pair made here stands in for the
 * IdP, and the API verifies with the public half. Runs against real
 * Postgres because the token is mapped to a directory row.
 */
const ownerUrl = process.env['DATABASE_URL'];
const appUrl = process.env['APP_DATABASE_URL'];

const CONFIG = OidcConfig.parse({
  issuer: 'https://idp.example.com',
  audience: 'fwcoach-api',
  jwksUrl: 'https://idp.example.com/jwks',
  adminGroup: 'fwcoach-admins',
});

const person = (
  employeeId: string,
  managerId: string | null,
  ssoSubject: string | null,
): SyntheticPerson => ({
  employeeId,
  ssoSubject,
  workEmail: `${employeeId}@example.com`,
  displayName: `Test ${employeeId}`,
  departmentId: 'aut-dept',
  managerId,
  effectiveFrom: new Date('2026-01-01T00:00:00Z'),
});

/** aut-lead manages aut-eng. aut-nosub has no SSO subject in the directory. */
const ORG = [
  person('aut-lead', null, 'sub-lead'),
  person('aut-eng', 'aut-lead', 'sub-eng'),
  person('aut-nosub', 'aut-lead', null),
];

const request = (headers: Record<string, string>) =>
  ({ headers, log: { warn: () => undefined } }) as unknown as FastifyRequest;

describe.runIf(ownerUrl && appUrl)('auth', () => {
  const owner = new pg.Client({ connectionString: ownerUrl });
  const pool = createPool(appUrl ?? '');
  let rows: OrgRows;
  let keys: JWTVerifyGetKey;
  let sign: (claims: Record<string, unknown>, options?: SignOptions) => Promise<string>;

  interface SignOptions {
    issuer?: string;
    audience?: string;
    expiresIn?: string;
    key?: CryptoKey;
  }

  beforeAll(async () => {
    await owner.connect();
    rows = await seedOrg(owner, ORG);
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    keys = createLocalJWKSet({
      keys: [{ ...(await exportJWK(publicKey)), kid: 'test', alg: 'RS256' }],
    });
    sign = (claims, options = {}) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid: 'test' })
        .setIssuer(options.issuer ?? CONFIG.issuer)
        .setAudience(options.audience ?? CONFIG.audience)
        .setIssuedAt()
        .setExpirationTime(options.expiresIn ?? '5 minutes')
        .sign(options.key ?? privateKey);
  });
  afterAll(async () => {
    await unseedOrg(owner, rows);
    await owner.end();
    await pool.end();
  });

  const viaOidc = async (token: string | null) =>
    resolvePrincipal(
      oidcIdentity(CONFIG, pool, keys),
      pool,
      request(token === null ? {} : { authorization: `Bearer ${token}` }),
    );

  describe('oidc', () => {
    it('maps sub to engineer.sso_subject', async () => {
      expect(await viaOidc(await sign({ sub: 'sub-eng' }))).toEqual({
        engineerId: 'aut-eng',
        roles: [Role.Engineer],
      });
    });

    it('derives manager from manager_edge', async () => {
      expect(await viaOidc(await sign({ sub: 'sub-lead' }))).toEqual({
        engineerId: 'aut-lead',
        roles: [Role.Engineer, Role.Manager],
      });
    });

    it('grants platform_admin from the configured group claim only', async () => {
      const admin = await viaOidc(await sign({ sub: 'sub-eng', groups: ['x', 'fwcoach-admins'] }));
      expect(admin).toMatchObject({ roles: [Role.Engineer, Role.PlatformAdmin] });
      const other = await viaOidc(
        await sign({ sub: 'sub-eng', groups: ['admins'], roles: ['platform_admin'] }),
      );
      expect(other).toMatchObject({ roles: [Role.Engineer] });
    });

    it('falls back to a verified work email only for a person with no SSO subject', async () => {
      const byEmail = await sign({
        sub: 'unknown-sub',
        email: 'AUT-NOSUB@example.com',
        email_verified: true,
      });
      expect(await viaOidc(byEmail)).toMatchObject({ engineerId: 'aut-nosub' });
      // aut-eng has an SSO subject, so its email alone is not enough.
      const spoof = await sign({
        sub: 'unknown-sub',
        email: 'aut-eng@example.com',
        email_verified: true,
      });
      expect(await viaOidc(spoof)).toBeNull();
    });

    it.each([
      ['missing', {}],
      ['false', { email_verified: false }],
      ['the string "true"', { email_verified: 'true' }],
    ])('refuses the email fallback when email_verified is %s', async (_name, claim) => {
      const token = await sign({ sub: 'unknown-sub', email: 'aut-nosub@example.com', ...claim });
      expect(await viaOidc(token)).toEqual({ refused: Refusal.EmailNotVerified });
    });

    it('refuses a valid token for someone not in the directory', async () => {
      expect(await viaOidc(await sign({ sub: 'sub-stranger' }))).toBeNull();
    });

    it('refuses a departed engineer, by SSO subject and by verified email', async () => {
      await owner.query(
        "update app.engineer set departed_at = now() where employee_id in ('aut-nosub', 'aut-eng')",
      );
      try {
        const byEmail = await sign({
          sub: 'x',
          email: 'aut-nosub@example.com',
          email_verified: true,
        });
        expect(await viaOidc(byEmail)).toEqual({ refused: Refusal.Departed });
        expect(await viaOidc(await sign({ sub: 'sub-eng' }))).toEqual({
          refused: Refusal.Departed,
        });
      } finally {
        await owner.query(
          "update app.engineer set departed_at = null where employee_id in ('aut-nosub', 'aut-eng')",
        );
      }
    });

    it('answers a refused sign-in with 403 and what to do', async () => {
      const app = buildApp({
        pool,
        authMode: AuthMode.Oidc,
        oidc: CONFIG,
        oidcKeys: keys,
        logger: false,
      });
      try {
        const unverified = await sign({ sub: 'x', email: 'aut-nosub@example.com' });
        const response = await app.inject({
          url: '/v1/me/data',
          headers: { authorization: `Bearer ${unverified}` },
        });
        expect(response.statusCode).toBe(403);
        expect(response.json<{ detail: string }>().detail).toMatch(/email_verified/);

        await owner.query(
          "update app.engineer set departed_at = now() where employee_id = 'aut-eng'",
        );
        const departed = await app.inject({
          url: '/v1/me/data',
          headers: { authorization: `Bearer ${await sign({ sub: 'sub-eng' })}` },
        });
        expect(departed.statusCode).toBe(403);
        expect(departed.json<{ detail: string }>().detail).toMatch(/left/);
      } finally {
        await owner.query(
          "update app.engineer set departed_at = null where employee_id = 'aut-eng'",
        );
        await app.close();
      }
    });

    it('refuses no token, a malformed one and another scheme', async () => {
      expect(await viaOidc(null)).toBeNull();
      expect(await viaOidc('not-a-jwt')).toBeNull();
      const basic = request({ authorization: 'Basic abc' });
      expect(await resolvePrincipal(oidcIdentity(CONFIG, pool, keys), pool, basic)).toBeNull();
    });

    it('refuses the wrong issuer, the wrong audience and an expired token', async () => {
      const claims = { sub: 'sub-eng' };
      expect(await viaOidc(await sign(claims, { issuer: 'https://evil.example.com' }))).toBeNull();
      expect(await viaOidc(await sign(claims, { audience: 'another-api' }))).toBeNull();
      expect(await viaOidc(await sign(claims, { expiresIn: '-1 minute' }))).toBeNull();
    });

    it('refuses a token signed by a key the issuer does not publish', async () => {
      const { privateKey } = await generateKeyPair('RS256');
      expect(await viaOidc(await sign({ sub: 'sub-eng' }, { key: privateKey }))).toBeNull();
    });

    it('refuses a token signed with a shared secret', async () => {
      const token = await new SignJWT({ sub: 'sub-eng' })
        .setProtectedHeader({ alg: 'HS256', kid: 'test' })
        .setIssuer(CONFIG.issuer)
        .setAudience(CONFIG.audience)
        .setExpirationTime('5 minutes')
        .sign(new TextEncoder().encode('a-shared-secret-of-at-least-32-bytes'));
      expect(await viaOidc(token)).toBeNull();
    });

    it('ignores dev headers', async () => {
      const dev = request({ 'x-dev-engineer': 'aut-eng', 'x-dev-roles': 'platform_admin' });
      expect(await resolvePrincipal(oidcIdentity(CONFIG, pool, keys), pool, dev)).toBeNull();
    });
  });

  describe('local', () => {
    const viaHeaders = (headers: Record<string, string>) =>
      resolvePrincipal(localIdentity, pool, request(headers));

    it('derives manager from manager_edge, never from X-Dev-Roles', async () => {
      const claimed = await viaHeaders({ 'x-dev-engineer': 'aut-eng', 'x-dev-roles': 'manager' });
      expect(claimed).toMatchObject({ roles: [Role.Engineer] });
      const lead = await viaHeaders({ 'x-dev-engineer': 'aut-lead' });
      expect(lead).toMatchObject({ roles: [Role.Engineer, Role.Manager] });
    });

    it('takes platform_admin from X-Dev-Roles and refuses a missing engineer header', async () => {
      const admin = await viaHeaders({
        'x-dev-engineer': 'aut-eng',
        'x-dev-roles': 'platform_admin',
      });
      expect(admin).toMatchObject({ roles: [Role.Engineer, Role.PlatformAdmin] });
      expect(await viaHeaders({ 'x-dev-roles': 'platform_admin' })).toBeNull();
    });
  });
});
