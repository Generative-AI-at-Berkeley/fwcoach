import { randomUUID } from 'node:crypto';

import { api } from '@fwcoach/contracts';
import {
  parseContract,
  parseProblem,
  seedOrg,
  unseedOrg,
  type OrgRows,
  type SyntheticPerson,
} from '@fwcoach/testkit';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { OidcConfig } from '../config.js';
import { createPool } from '../db.js';
import { ENGINEER_ROUTE } from './engineers.js';

/**
 * What the BE-2 routes return and what they record (issue #7, acceptance 2,
 * 5 and 6). Who gets which status is in authz-matrix.int.test.ts.
 *
 * idr-a2 moved from idr-ma to idr-mb in the reorg, and has one event before
 * it and two after, on two days.
 */
const ownerUrl = process.env['DATABASE_URL'];
const appUrl = process.env['APP_DATABASE_URL'];

const REORG = new Date('2026-06-01T00:00:00Z');
const YEAR = 'from=2026-01-01&to=2026-12-31';
const BEFORE_REORG = 'from=2026-03-01&to=2026-04-01';

const at = (
  employeeId: string,
  managerId: string | null,
  effectiveFrom = new Date('2026-01-01T00:00:00Z'),
): SyntheticPerson => ({
  employeeId,
  ssoSubject: `sub-${employeeId}`,
  workEmail: `${employeeId}@example.com`,
  displayName: `Test ${employeeId}`,
  departmentId: 'idr-dept',
  managerId,
  effectiveFrom,
});

const ORG: SyntheticPerson[] = [
  at('idr-top', null),
  at('idr-ma', 'idr-top'),
  at('idr-mb', 'idr-top'),
  at('idr-a1', 'idr-ma'),
  at('idr-a2', 'idr-ma'),
  at('idr-a2', 'idr-mb', REORG),
  at('idr-admin', null),
];

const as = (engineerId: string) => ({ 'x-dev-engineer': engineerId });
const ADMIN = { 'x-dev-engineer': 'idr-admin', 'x-dev-roles': 'platform_admin' };

const EVENTS = [
  { at: '2026-03-10T09:00:00Z', harness: 'claude-code', session: 'idr-s1' },
  { at: '2026-09-01T09:00:00Z', harness: 'claude-code', session: 'idr-s2' },
  { at: '2026-09-02T09:00:00Z', harness: 'kiro', session: 'idr-s3' },
];
/** A payload value that must never appear in a response. */
const SECRET_VALUE = 'idr-payload-value-not-for-output';

describe.runIf(ownerUrl && appUrl)('BE-2 routes', () => {
  const owner = new pg.Client({ connectionString: ownerUrl });
  const pool = createPool(appUrl ?? '');
  const app = buildApp({ pool, authMode: 'local', logger: false });
  let rows: OrgRows;

  const get = (url: string, headers: Record<string, string>) => app.inject({ url, headers });
  const views = async (viewer: string, subject: string) => {
    const result = await owner.query<{ route: string }>(
      'select route from app.access_log where viewer_id = $1 and subject_id = $2',
      [viewer, subject],
    );
    return result.rows.map((row) => row.route);
  };
  const insertEvents = async (
    engineerId: string,
    events: { at: string; harness: string; session: string }[],
  ) => {
    await owner.query(
      `insert into app.event
         (msg_id, occurred_at, device_id, engineer_id, harness, event_type, session_id, payload)
       select m, o, 'idr-device-' || $1, $1, h, 'token_usage', s,
              jsonb_build_object('model', $6::text, 'input_tokens', 5)
         from unnest($2::uuid[], $3::timestamptz[], $4::text[], $5::text[]) as e (m, o, h, s)`,
      [
        engineerId,
        events.map(() => randomUUID()),
        events.map((e) => e.at),
        events.map((e) => e.harness),
        events.map((e) => e.session),
        SECRET_VALUE,
      ],
    );
  };
  const clean = async () => {
    await owner.query("delete from app.request_rollup_daily where engineer_id like 'idr-%'");
    await owner.query("delete from app.skill_install_daily where engineer_id like 'idr-%'");
    await owner.query("delete from app.skill_usage_fact where engineer_id like 'idr-%'");
    await owner.query("delete from app.skill_dim where skill_id like 'idr-%'");
    await owner.query("delete from app.event where device_id like 'idr-device-%'");
    await owner.query("delete from app.device where device_id like 'idr-device-%'");
  };

  beforeAll(async () => {
    await owner.connect();
    await clean();
    rows = await seedOrg(owner, ORG);
    for (const month of ['2026-03-01', '2026-09-01']) {
      await owner.query('select app.ensure_event_partitions($1::date, 1)', [month]);
    }
    await owner.query(
      `insert into app.device (device_id, engineer_id, first_seen_at, last_seen_at)
       values ('idr-device-idr-a2', 'idr-a2', '2026-03-10T09:00:00Z', '2026-09-02T09:00:00Z')`,
    );
    await insertEvents('idr-a2', EVENTS);
    // Rollups as BE-3's job writes them. Kiro records credits and no tokens,
    // and nothing on its row could be priced.
    await owner.query(
      `insert into app.request_rollup_daily
         (day, engineer_id, harness, requests, requests_with_tokens, requests_with_total,
          tokens_total, credits, cost_usd, cost_coverage)
       values ('2026-09-01', 'idr-a2', 'claude-code', 2, 2, 2, 100, null, 0.5, 1),
              ('2026-09-02', 'idr-a2', 'kiro', 1, 0, 0, null, 3, null, 0)`,
    );
    // One skill installed before the reorg and after, used once after.
    await owner.query(
      `insert into app.skill_dim (harness, skill_id, name, last_seen)
       values ('claude-code', 'idr-skill', 'idr skill', '2026-09-02T00:00:00Z')`,
    );
    await owner.query(
      `insert into app.skill_install_daily (day, engineer_id, harness, skill_id)
       values ('2026-03-10', 'idr-a2', 'claude-code', 'idr-skill'),
              ('2026-09-02', 'idr-a2', 'claude-code', 'idr-skill')`,
    );
    await owner.query(
      `insert into app.skill_usage_fact (day, engineer_id, harness, skill_id, invocations)
       values ('2026-09-01', 'idr-a2', 'claude-code', 'idr-skill', 4)`,
    );
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    await clean();
    await unseedOrg(owner, rows);
    await owner.end();
    await pool.end();
  });

  describe('GET /v1/me/data', () => {
    it('returns the caller, their devices and the rows behind their numbers', async () => {
      const res = await get(`/v1/me/data?${YEAR}`, as('idr-a2'));
      const body = parseContract(api.MyData, res);

      expect(body.engineer).toEqual({
        id: 'idr-a2',
        name: 'Test idr-a2',
        orgUnit: { id: 'idr-dept', name: 'idr-dept' },
      });
      // No reports today, so the dashboard offers only their own pages.
      expect(body.roles).toEqual([api.Role.Engineer]);
      expect(body.devices).toEqual([
        {
          deviceId: 'idr-device-idr-a2',
          agentVersion: null,
          firstSeenAt: '2026-03-10T09:00:00.000Z',
          lastSeenAt: '2026-09-02T09:00:00.000Z',
        },
      ]);
      expect(body.harnesses).toEqual([
        {
          harness: 'claude-code',
          activeDays: 2,
          sessions: 2,
          tokens: 100,
          credits: null,
          cost: { costUsd: 0.5, costCoverage: 1 },
        },
        {
          harness: 'kiro',
          activeDays: 1,
          sessions: 1,
          tokens: null,
          credits: 3,
          cost: { costUsd: null, costCoverage: 0 },
        },
      ]);
      expect(body.totalEvents).toBe(3);
      expect(body.events.map((e) => e.occurredAt)).toEqual([
        '2026-09-02T09:00:00.000Z',
        '2026-09-01T09:00:00.000Z',
        '2026-03-10T09:00:00.000Z',
      ]);
      expect(body.events[0]).toMatchObject({
        eventType: 'token_usage',
        sessionId: 'idr-s3',
        fields: ['input_tokens', 'model'],
      });
      expect(body.nextCursor).toBeNull();
      expect(body.retentionMonths).toBe(13);
    });

    it('names stored payload fields and never sends their values', async () => {
      const res = await get(`/v1/me/data?${YEAR}`, as('idr-a2'));
      expect(res.body).not.toContain(SECRET_VALUE);
    });

    it("returns only the caller: a manager sees their own rows, not a report's", async () => {
      const body = parseContract(api.MyData, await get(`/v1/me/data?${YEAR}`, as('idr-mb')));
      expect(body.engineer.id).toBe('idr-mb');
      expect(body.roles).toEqual([api.Role.Engineer, api.Role.Manager]);
      expect(body.totalEvents).toBe(0);
      expect(body.devices).toEqual([]);
    });

    it('keeps to the range', async () => {
      const body = parseContract(
        api.MyData,
        await get(`/v1/me/data?${BEFORE_REORG}`, as('idr-a2')),
      );
      expect(body.range).toEqual({ from: '2026-03-01', to: '2026-04-01' });
      expect(body.totalEvents).toBe(1);
    });

    it('pages through events without repeating or skipping one', async () => {
      const many = Array.from({ length: 101 }, (_, n) => ({
        at: `2026-09-03T10:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}Z`,
        harness: 'cursor',
        session: `idr-page-${String(n)}`,
      }));
      await insertEvents('idr-a1', many);

      const first = parseContract(api.MyData, await get(`/v1/me/data?${YEAR}`, as('idr-a1')));
      expect(first.totalEvents).toBe(101);
      expect(first.events).toHaveLength(100);
      expect(first.nextCursor).not.toBeNull();

      const second = parseContract(
        api.MyData,
        await get(`/v1/me/data?${YEAR}&cursor=${first.nextCursor ?? ''}`, as('idr-a1')),
      );
      expect(second.events.map((e) => e.sessionId)).toEqual(['idr-page-0']);
      expect(second.nextCursor).toBeNull();
      expect(first.events.map((e) => e.sessionId)).not.toContain('idr-page-0');
    });

    it('answers 404 for a caller who is not in the directory', async () => {
      const res = await get('/v1/me/data', as('idr-stranger'));
      expect(res.statusCode).toBe(404);
      expect(parseProblem(res).detail).toMatch(/not in the directory/);
    });

    it.each([
      'from=2026-02-30',
      'from=2026-05-01&to=2026-04-01',
      'from=2024-01-01&to=2026-01-01',
      'cursor=xyz',
    ])('answers 400 for ?%s', async (query) => {
      const res = await get(`/v1/me/data?${query}`, as('idr-a2'));
      expect(res.statusCode).toBe(400);
      parseProblem(res);
    });
  });

  describe('GET /v1/engineers/{engineerId}', () => {
    const detail = async (query: string, headers: Record<string, string>) =>
      parseContract(api.EngineerDetail, await get(`/v1/engineers/idr-a2?${query}`, headers));

    it('shows the chain as of the end of the range, top first', async () => {
      expect((await detail(YEAR, ADMIN)).chain).toEqual([
        { id: 'idr-top', name: 'Test idr-top' },
        { id: 'idr-mb', name: 'Test idr-mb' },
      ]);
      expect((await detail(BEFORE_REORG, ADMIN)).chain).toEqual([
        { id: 'idr-top', name: 'Test idr-top' },
        { id: 'idr-ma', name: 'Test idr-ma' },
      ]);
    });

    it('shows the new manager only the days from the reorg on', async () => {
      // The range spans the reorg. The March day belongs to the old manager.
      expect((await detail(YEAR, as('idr-mb'))).harnesses).toEqual([
        { harness: 'claude-code', activeDays: 1 },
        { harness: 'kiro', activeDays: 1 },
      ]);
      expect((await detail(YEAR, ADMIN)).harnesses).toEqual([
        { harness: 'claude-code', activeDays: 2 },
        { harness: 'kiro', activeDays: 1 },
      ]);
    });

    it('shows the old manager the days before the reorg, and refuses later ranges', async () => {
      expect((await detail(BEFORE_REORG, as('idr-ma'))).harnesses).toEqual([
        { harness: 'claude-code', activeDays: 1 },
      ]);
      expect((await get(`/v1/engineers/idr-a2?${YEAR}`, as('idr-ma'))).statusCode).toBe(403);
      expect((await get(`/v1/engineers/idr-a2?${BEFORE_REORG}`, as('idr-mb'))).statusCode).toBe(
        403,
      );
    });

    it('lists installed skills from the days the caller may see', async () => {
      expect((await detail(YEAR, as('idr-mb'))).skillsInstalled).toEqual([
        { skillId: 'idr-skill', name: 'idr skill', invocations: 4 },
      ]);
      // The old manager sees the March snapshot and none of the later use.
      expect((await detail(BEFORE_REORG, as('idr-ma'))).skillsInstalled).toEqual([
        { skillId: 'idr-skill', name: 'idr skill', invocations: 0 },
      ]);
    });

    it('writes exactly one access_log row for each successful call', async () => {
      const before = await views('idr-top', 'idr-a1');
      expect((await get('/v1/engineers/idr-a1', as('idr-top'))).statusCode).toBe(200);
      expect(await views('idr-top', 'idr-a1')).toEqual([...before, ENGINEER_ROUTE]);
      expect((await get('/v1/engineers/idr-a1', as('idr-top'))).statusCode).toBe(200);
      expect(await views('idr-top', 'idr-a1')).toHaveLength(before.length + 2);
    });

    it('records a view of yourself too', async () => {
      const before = await views('idr-a1', 'idr-a1');
      expect((await get('/v1/engineers/idr-a1', as('idr-a1'))).statusCode).toBe(200);
      expect(await views('idr-a1', 'idr-a1')).toHaveLength(before.length + 1);
    });

    it('writes nothing for a refused, missing, malformed or anonymous call', async () => {
      const logged = async () => {
        const result = await owner.query<{ n: number }>(
          `select count(*)::int as n from app.access_log
            where viewer_id like 'idr-%' or subject_id like 'idr-%'`,
        );
        return result.rows[0]?.n;
      };
      const before = await logged();
      expect((await get('/v1/engineers/idr-a2', as('idr-a1'))).statusCode).toBe(403);
      expect((await get('/v1/engineers/idr-nobody', ADMIN)).statusCode).toBe(404);
      expect((await get('/v1/engineers/idr-a2?from=nope', ADMIN)).statusCode).toBe(400);
      expect((await get('/v1/engineers/idr-a2', {})).statusCode).toBe(401);
      expect(await logged()).toBe(before);
    });
  });

  describe('GET /v1/admin/access-log', () => {
    it('lists who viewed a subject, newest first, with names', async () => {
      expect((await get('/v1/engineers/idr-top', as('idr-top'))).statusCode).toBe(200);
      expect((await get('/v1/engineers/idr-top', ADMIN)).statusCode).toBe(200);

      const body = parseContract(
        api.AccessLog,
        await get('/v1/admin/access-log?subject=idr-top', ADMIN),
      );
      expect(body.total).toBeGreaterThanOrEqual(2);
      expect(body.entries.slice(0, 2)).toMatchObject([
        {
          viewer: { id: 'idr-admin', name: 'Test idr-admin' },
          subject: { id: 'idr-top', name: 'Test idr-top' },
          route: ENGINEER_ROUTE,
        },
        { viewer: { id: 'idr-top', name: 'Test idr-top' }, subject: { id: 'idr-top' } },
      ]);
      expect(body.entries.every((entry) => entry.subject.id === 'idr-top')).toBe(true);
    });

    it('pages by cursor and counts the whole range', async () => {
      const subject = `idr-paged-${randomUUID()}`;
      await owner.query(
        `insert into app.access_log (viewer_id, subject_id, route)
         select 'idr-admin', $1, $2 from generate_series(1, 101)`,
        [subject, ENGINEER_ROUTE],
      );
      const url = `/v1/admin/access-log?subject=${subject}`;
      const first = parseContract(api.AccessLog, await get(url, ADMIN));
      expect(first.total).toBe(101);
      expect(first.entries).toHaveLength(100);
      // A subject with no directory row is shown by ID.
      expect(first.entries[0]?.subject).toEqual({ id: subject, name: subject });

      const second = parseContract(
        api.AccessLog,
        await get(`${url}&cursor=${first.nextCursor ?? ''}`, ADMIN),
      );
      expect(second.entries).toHaveLength(1);
      expect(second.nextCursor).toBeNull();
    });

    it('keeps to the date range', async () => {
      const body = parseContract(
        api.AccessLog,
        await get('/v1/admin/access-log?from=2025-01-01&to=2025-02-01', ADMIN),
      );
      expect(body).toMatchObject({ entries: [], total: 0, nextCursor: null });
    });

    it('answers 400 for a bad cursor', async () => {
      const res = await get('/v1/admin/access-log?cursor=!!', ADMIN);
      expect(res.statusCode).toBe(400);
      parseProblem(res);
    });
  });

  describe('oidc mode', () => {
    it('serves a bearer token from the issuer and ignores dev headers', async () => {
      const oidc = OidcConfig.parse({
        issuer: 'https://idp.example.com',
        audience: 'fwcoach-api',
        jwksUrl: 'https://idp.example.com/jwks',
        adminGroup: 'fwcoach-admins',
      });
      const { publicKey, privateKey } = await generateKeyPair('RS256');
      const oidcKeys = createLocalJWKSet({
        keys: [{ ...(await exportJWK(publicKey)), kid: 'test', alg: 'RS256' }],
      });
      const token = await new SignJWT({ sub: 'sub-idr-a2' })
        .setProtectedHeader({ alg: 'RS256', kid: 'test' })
        .setIssuer(oidc.issuer)
        .setAudience(oidc.audience)
        .setExpirationTime('5 minutes')
        .sign(privateKey);

      const secured = buildApp({ pool, authMode: 'oidc', oidc, oidcKeys, logger: false });
      try {
        const ok = await secured.inject({
          url: '/v1/me/data',
          headers: { authorization: `Bearer ${token}` },
        });
        expect(parseContract(api.MyData, ok).engineer.id).toBe('idr-a2');
        expect(
          (await secured.inject({ url: '/v1/me/data', headers: as('idr-a2') })).statusCode,
        ).toBe(401);
        expect(
          (
            await secured.inject({
              url: '/v1/engineers/idr-a1',
              headers: { authorization: `Bearer ${token}` },
            })
          ).statusCode,
        ).toBe(403);
      } finally {
        await secured.close();
      }
    });
  });
});
