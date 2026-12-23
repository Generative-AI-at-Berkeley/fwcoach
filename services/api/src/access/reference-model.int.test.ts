import * as fc from 'fast-check';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { canSee, reportsTo, type ModelEdge } from './reference-model.js';

/**
 * Differential test (issue #7, acceptance 3). Random org trees with random
 * reorgs go into the real tables, and app.reports_to and app.can_view must
 * agree with the TypeScript reference model for every viewer, subject and
 * day. One disagreement fails the run and fast-check prints the smallest org
 * that shows it.
 *
 * Runs as the owner inside a transaction that is rolled back, so nothing is
 * left behind and concurrent test files never see these rows.
 */
const ownerUrl = process.env['DATABASE_URL'];

const RUNS = 500;
/** Day 0. Edges and the days asked about are offsets from here. */
const EPOCH = Date.UTC(2026, 0, 1);
const HORIZON_DAYS = 12;

const day = (offset: number) => new Date(EPOCH + offset * 86_400_000).toISOString().slice(0, 10);
const id = (n: number) => `dif-${String(n)}`;

interface RandomOrg {
  people: string[];
  edges: ModelEdge[];
}

/**
 * Up to eight people. Each has up to three reporting periods that never
 * overlap (the exclusion constraint would refuse them), possibly with gaps,
 * each to a random other person. Managers are unconstrained, so some orgs
 * hold cycles, which the rule must survive.
 */
const randomOrg: fc.Arbitrary<RandomOrg> = fc.integer({ min: 2, max: 8 }).chain((size) => {
  const people = Array.from({ length: size }, (_, n) => id(n));
  const periods = fc.array(
    fc.record({
      manager: fc.integer({ min: 1, max: size - 1 }),
      open: fc.boolean(),
    }),
    { maxLength: 3 },
  );
  const boundaries = fc.uniqueArray(fc.integer({ min: 0, max: HORIZON_DAYS }), {
    minLength: 6,
    maxLength: 6,
  });
  return fc
    .array(fc.tuple(periods, boundaries), { minLength: size, maxLength: size })
    .map((perPerson) => ({
      people,
      edges: perPerson.flatMap(([list, cuts], n) => {
        const sorted = [...cuts].sort((a, b) => a - b);
        return list.map(({ manager, open }, i): ModelEdge => {
          const last = i === list.length - 1;
          return {
            engineerId: id(n),
            // An offset from the person's own index, so nobody manages themselves.
            managerId: id((n + manager) % size),
            validFrom: day(sorted[2 * i] ?? 0),
            validTo: last && open ? null : day(sorted[2 * i + 1] ?? 0),
          };
        });
      }),
    }));
});

interface Answer {
  viewer: string;
  subject: string;
  day: string;
  reports_to: boolean;
  as_engineer: boolean;
  as_admin: boolean;
}

describe.runIf(ownerUrl)('access rule: SQL against the reference model', () => {
  const owner = new pg.Client({ connectionString: ownerUrl });
  beforeAll(() => owner.connect());
  afterAll(() => owner.end());

  async function sqlAnswers(org: RandomOrg): Promise<Answer[]> {
    await owner.query('begin');
    try {
      await owner.query("insert into app.org_unit (id, name) values ('dif-dept', 'dif-dept')");
      await owner.query(
        `insert into app.engineer (employee_id, work_email, display_name, department_id)
         select p, p || '@example.com', p, 'dif-dept' from unnest($1::text[]) p`,
        [org.people],
      );
      await owner.query(
        `insert into app.manager_edge (engineer_id, manager_id, valid_from, valid_to)
         select * from unnest($1::text[], $2::text[], $3::date[], $4::date[])`,
        [
          org.edges.map((e) => e.engineerId),
          org.edges.map((e) => e.managerId),
          org.edges.map((e) => e.validFrom),
          org.edges.map((e) => e.validTo),
        ],
      );
      const { rows } = await owner.query<Answer>(
        `select v as viewer, s as subject, d::text as day,
                app.reports_to(v, s, d) as reports_to,
                app.can_view(v, 'engineer', s, d) as as_engineer,
                app.can_view(v, 'engineer,platform_admin', s, d) as as_admin
           from unnest($1::text[]) v, unnest($1::text[]) s, unnest($2::date[]) d`,
        [org.people, Array.from({ length: HORIZON_DAYS + 2 }, (_, n) => day(n - 1))],
      );
      return rows;
    } finally {
      await owner.query('rollback');
    }
  }

  it(`agrees on ${String(RUNS)} random org trees with reorgs`, { timeout: 120_000 }, async () => {
    await fc.assert(
      fc.property(randomOrg, async (org) => {
        const answers = await sqlAnswers(org);
        expect(answers).toHaveLength(org.people.length ** 2 * (HORIZON_DAYS + 2));
        for (const a of answers) {
          const expected = {
            ...a,
            reports_to: reportsTo(a.viewer, a.subject, a.day, org.edges),
            as_engineer: canSee(
              { id: a.viewer, platformAdmin: false },
              a.subject,
              a.day,
              org.edges,
            ),
            as_admin: canSee({ id: a.viewer, platformAdmin: true }, a.subject, a.day, org.edges),
          };
          expect(a).toEqual(expected);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('refuses a caller with no identity, whatever the roles say', async () => {
    const { rows } = await owner.query<{ empty: boolean; missing: boolean }>(
      `select app.can_view('', 'platform_admin', 'dif-0', current_date) as empty,
              app.can_view(null, 'platform_admin', 'dif-0', current_date) as missing`,
    );
    expect(rows[0]).toEqual({ empty: false, missing: false });
  });
});
