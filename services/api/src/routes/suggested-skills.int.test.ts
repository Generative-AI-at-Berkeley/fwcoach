import { api } from '@fwcoach/contracts';
import {
  parseContract,
  seedOrg,
  unseedOrg,
  type OrgRows,
  type SyntheticPerson,
} from '@fwcoach/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { createPool } from '../db.js';

/**
 * suggestedSkills on GET /v1/engineers/{id} (BE-3), and the department
 * aggregate behind it, app.department_skill_share.
 *
 * sug-dept has 7 current people: sug-m and the five who report to sug-m, plus
 * sug-x, who reports to sug-o in another department. sug-m may not read
 * sug-x's rows, but sug-x counts in the share. sug-gone left before the range.
 * sug-tiny has 3 people, under the 5-person floor.
 *
 * sug-m sees every current member of sug-dept but sug-x, so a share would let
 * sug-m subtract what they can see and learn what sug-x used. sug-e1 sees only
 * themselves, which leaves 6 people unseen.
 */
const ownerUrl = process.env['DATABASE_URL'];
const appUrl = process.env['APP_DATABASE_URL'];

const SEPTEMBER = 'from=2026-09-01&to=2026-10-01';

const person = (
  employeeId: string,
  managerId: string | null,
  departmentId = 'sug-dept',
): SyntheticPerson => ({
  employeeId,
  ssoSubject: `sub-${employeeId}`,
  workEmail: `${employeeId}@example.com`,
  displayName: `Test ${employeeId}`,
  departmentId,
  managerId,
  effectiveFrom: new Date('2026-01-01T00:00:00Z'),
});

const ORG = [
  person('sug-m', null),
  person('sug-e1', 'sug-m'),
  person('sug-e2', 'sug-m'),
  person('sug-e3', 'sug-m'),
  person('sug-e4', 'sug-m'),
  person('sug-e5', 'sug-m'),
  person('sug-o', null, 'sug-other'),
  person('sug-x', 'sug-o'),
  person('sug-admin', null, 'sug-other'),
  person('sug-gone', 'sug-m'),
  person('sug-t1', null, 'sug-tiny'),
  person('sug-t2', 'sug-t1', 'sug-tiny'),
  person('sug-t3', 'sug-t1', 'sug-tiny'),
];

/** [engineer, harness, skill]. Each used on 2026-09-10. */
const USES = [
  // 3 of 7: suggested.
  ['sug-e2', 'claude-code', 'sug-popular'],
  ['sug-e3', 'claude-code', 'sug-popular'],
  ['sug-x', 'claude-code', 'sug-popular'],
  // 5 of 7 across two harnesses. sug-e2 on both counts once.
  ['sug-e2', 'claude-code', 'sug-wide'],
  ['sug-e2', 'kiro', 'sug-wide'],
  ['sug-e3', 'claude-code', 'sug-wide'],
  ['sug-e4', 'kiro', 'sug-wide'],
  ['sug-e5', 'kiro', 'sug-wide'],
  ['sug-x', 'kiro', 'sug-wide'],
  // Popular, but sug-e1 has it installed.
  ['sug-e2', 'claude-code', 'sug-installed'],
  ['sug-e3', 'claude-code', 'sug-installed'],
  ['sug-e4', 'claude-code', 'sug-installed'],
  // 2 current users and one who left: under the 3-user floor.
  ['sug-e2', 'claude-code', 'sug-rare'],
  ['sug-x', 'claude-code', 'sug-rare'],
  ['sug-gone', 'claude-code', 'sug-rare'],
  // Everyone in the tiny department.
  ['sug-t1', 'claude-code', 'sug-popular'],
  ['sug-t2', 'claude-code', 'sug-popular'],
  ['sug-t3', 'claude-code', 'sug-popular'],
] as const;

describe.runIf(ownerUrl && appUrl)('suggested skills', () => {
  const owner = new pg.Client({ connectionString: ownerUrl });
  const pool = createPool(appUrl ?? '');
  const app = buildApp({ pool, authMode: 'local', logger: false });
  let rows: OrgRows;

  const as = (engineerId: string, roles = '') => ({
    'x-dev-engineer': engineerId,
    ...(roles ? { 'x-dev-roles': roles } : {}),
  });
  const suggested = async (subject: string, headers: Record<string, string>) => {
    const response = await app.inject({ url: `/v1/engineers/${subject}?${SEPTEMBER}`, headers });
    return { body: response.body, detail: parseContract(api.EngineerDetail, response) };
  };

  /** Runs `sql` as the API role with the caller set, the way withCaller does. */
  const asCaller = async <T extends pg.QueryResultRow>(
    viewer: string | null,
    sql: string,
    values: unknown[],
  ) => {
    const client = await pool.connect();
    try {
      await client.query('begin');
      if (viewer !== null) {
        await client.query("select set_config('app.engineer_id', $1, true)", [viewer]);
        await client.query("select set_config('app.roles', '', true)");
      }
      return await client.query<T>(sql, values);
    } finally {
      await client.query('rollback');
      client.release();
    }
  };
  const share = (viewer: string | null, subject: string) =>
    asCaller(viewer, `select * from app.department_skill_share($1, '2026-09-01', '2026-10-01')`, [
      subject,
    ]);

  const clean = async () => {
    await owner.query("delete from app.skill_install_daily where engineer_id like 'sug-%'");
    await owner.query("delete from app.skill_usage_fact where engineer_id like 'sug-%'");
    await owner.query("delete from app.skill_dim where skill_id like 'sug-%'");
  };

  beforeAll(async () => {
    await owner.connect();
    await clean();
    rows = await seedOrg(owner, ORG);
    await owner.query(
      "update app.engineer set departed_at = '2026-08-01T00:00:00Z' where employee_id = 'sug-gone'",
    );
    await owner.query(
      `insert into app.skill_dim (harness, skill_id, name, last_seen)
       select distinct h, s, 'Skill ' || s, '2026-09-10T00:00:00Z'::timestamptz
         from unnest($1::text[], $2::text[]) as u (h, s)`,
      [USES.map((u) => u[1]), USES.map((u) => u[2])],
    );
    await owner.query(
      `insert into app.skill_usage_fact (day, engineer_id, harness, skill_id, invocations)
       select '2026-09-10', e, h, s, 2 from unnest($1::text[], $2::text[], $3::text[]) as u (e, h, s)`,
      [USES.map((u) => u[0]), USES.map((u) => u[1]), USES.map((u) => u[2])],
    );
    await owner.query(
      `insert into app.skill_install_daily (day, engineer_id, harness, skill_id)
       values ('2026-09-15', 'sug-e1', 'claude-code', 'sug-installed')`,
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

  it("returns the department's share per skill, most used first, minus installed skills", async () => {
    const { detail } = await suggested('sug-e1', as('sug-e1'));
    expect(detail.suggestedSkills).toEqual([
      { skillId: 'sug-wide', name: 'Skill sug-wide', departmentActiveShare: 5 / 7 },
      { skillId: 'sug-popular', name: 'Skill sug-popular', departmentActiveShare: 3 / 7 },
    ]);
  });

  it('gives the engineer and an admin the same department figure', async () => {
    const bySelf = (await suggested('sug-e1', as('sug-e1'))).detail.suggestedSkills;
    expect(bySelf).not.toEqual([]);
    expect(
      (await suggested('sug-e1', as('sug-admin', 'platform_admin'))).detail.suggestedSkills,
    ).toEqual(bySelf);
  });

  it('returns nothing to a caller who cannot see under 5 people in the department', async () => {
    // sug-m sees sug-e2 and sug-e3 use sug-popular. With its 3/7 share, sug-m
    // would know sug-x used it too.
    expect((await suggested('sug-e1', as('sug-m'))).detail.suggestedSkills).toEqual([]);
    expect((await share('sug-m', 'sug-e1')).rows).toEqual([]);
  });

  it('suppresses departments under 5 people and skills under 3 users', async () => {
    expect((await suggested('sug-t1', as('sug-t1'))).detail.suggestedSkills).toEqual([]);
    // sug-rare has two current users. The one who left does not count.
    const ids = (await suggested('sug-e1', as('sug-e1'))).detail.suggestedSkills.map(
      (s) => s.skillId,
    );
    expect(ids).not.toContain('sug-rare');
  });

  it('does not leak any individual through the aggregate', async () => {
    // sug-x's use is in the share, but sug-m still cannot read sug-x's rows.
    const direct = await asCaller(
      'sug-m',
      "select engineer_id from app.skill_usage_fact where engineer_id = 'sug-x'",
      [],
    );
    expect(direct.rows).toEqual([]);

    // The aggregate carries skills and shares only, never a person.
    const result = await share('sug-m', 'sug-e1');
    expect(result.fields.map((f) => f.name)).toEqual([
      'skill_id',
      'name',
      'department_active_share',
    ]);
    const { body } = await suggested('sug-e1', as('sug-m'));
    for (const other of ['sug-e2', 'sug-e3', 'sug-e4', 'sug-e5', 'sug-x', 'sug-gone']) {
      expect(body).not.toContain(other);
    }

    // It cannot be pointed at someone the caller may not view, so it is no
    // probe into another department or another subtree.
    await expect(share('sug-e1', 'sug-t1')).rejects.toMatchObject({ code: '42501' });
    await expect(share('sug-m', 'sug-x')).rejects.toMatchObject({ code: '42501' });
    await expect(share(null, 'sug-e1')).rejects.toMatchObject({ code: '42501' });

    // The API role cannot take on the aggregate's role to read raw rows.
    await expect(asCaller('sug-m', 'set role fwcoach_department_share', [])).rejects.toThrow();
  });

  it('returns nothing for a range with no use', async () => {
    const response = await app.inject({
      url: '/v1/engineers/sug-e1?from=2026-03-01&to=2026-04-01',
      headers: as('sug-m'),
    });
    expect(parseContract(api.EngineerDetail, response).suggestedSkills).toEqual([]);
  });
});

/**
 * The unseen floor must hold on every day of the range, not only its first
 * and last. sgb-dept has 6 people: sgb-m and the five who report to sgb-m.
 * sgb-x reports to sgb-o, outside sgb-m's subtree, from 2026-09-05 to
 * 2026-09-20, and uses the skill on 2026-09-10. sgb-m may read sgb-x on
 * 2026-09-01 and 2026-09-30, but not on 2026-09-10.
 */
const AWAY_ORG: SyntheticPerson[] = [
  person('sgb-m', null, 'sgb-dept'),
  ...['sgb-e1', 'sgb-e2', 'sgb-e3', 'sgb-e4'].map((id) => person(id, 'sgb-m', 'sgb-dept')),
  person('sgb-x', 'sgb-m', 'sgb-dept'),
  { ...person('sgb-x', 'sgb-o', 'sgb-dept'), effectiveFrom: new Date('2026-09-05T00:00:00Z') },
  { ...person('sgb-x', 'sgb-m', 'sgb-dept'), effectiveFrom: new Date('2026-09-20T00:00:00Z') },
  person('sgb-o', null, 'sgb-other'),
];

describe.runIf(ownerUrl && appUrl)('suggested skills across a move away and back', () => {
  const owner = new pg.Client({ connectionString: ownerUrl });
  const pool = createPool(appUrl ?? '');
  const app = buildApp({ pool, authMode: 'local', logger: false });
  let rows: OrgRows;

  const clean = async () => {
    await owner.query("delete from app.skill_usage_fact where engineer_id like 'sgb-%'");
    await owner.query("delete from app.skill_dim where skill_id like 'sgb-%'");
  };

  beforeAll(async () => {
    await owner.connect();
    await clean();
    rows = await seedOrg(owner, AWAY_ORG);
    await owner.query(
      `insert into app.skill_dim (harness, skill_id, name, last_seen)
       values ('claude-code', 'sgb-skill', 'Skill sgb-skill', '2026-09-10T00:00:00Z')`,
    );
    await owner.query(
      `insert into app.skill_usage_fact (day, engineer_id, harness, skill_id, invocations)
       select '2026-09-10', e, 'claude-code', 'sgb-skill', 1 from unnest($1::text[]) e`,
      [['sgb-e1', 'sgb-e2', 'sgb-x']],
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

  it('returns nothing to a caller who could not see someone on a day inside the range', async () => {
    // sgb-m sees sgb-e1 and sgb-e2 use the skill. A 3/6 share would tell
    // sgb-m that sgb-x used it while reporting elsewhere.
    const response = await app.inject({
      url: `/v1/engineers/sgb-e3?${SEPTEMBER}`,
      headers: { 'x-dev-engineer': 'sgb-m' },
    });
    expect(parseContract(api.EngineerDetail, response).suggestedSkills).toEqual([]);
  });

  it('still answers a caller who sees everyone on every day', async () => {
    const response = await app.inject({
      url: `/v1/engineers/sgb-e3?${SEPTEMBER}`,
      headers: { 'x-dev-engineer': 'sgb-admin', 'x-dev-roles': 'platform_admin' },
    });
    expect(parseContract(api.EngineerDetail, response).suggestedSkills).toEqual([
      { skillId: 'sgb-skill', name: 'Skill sgb-skill', departmentActiveShare: 3 / 6 },
    ]);
  });
});
