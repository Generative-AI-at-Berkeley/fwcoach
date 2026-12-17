import type { DirectoryRecord } from '@fwcoach/contracts';

/**
 * A synthetic org for tests and the demo. The spec's acceptance run needs at
 * least ten engineers across three departments and two management levels,
 * plus one reorg so effective dating is exercised.
 *
 * Generated data is deterministic for a given seed, so a failing test
 * reproduces, and obviously fake (example.com, invented names) so it can never
 * be mistaken for, or mixed with, a real roster.
 */
export interface SyntheticOrgOptions {
  seed: number;
  departments: number;
  /** Management levels below the top leader. */
  levels: number;
  engineersPerTeam: number;
  /** Move one team to a new manager on this date, to test effective dating. */
  reorgOn?: Date;
}

/**
 * Same shape the directory sync produces. A person who changes manager in
 * the reorg appears twice, once per effective date.
 */
export type SyntheticPerson = DirectoryRecord;

const GIVEN = ['Alder', 'Briar', 'Cedar', 'Dune', 'Ember', 'Fern', 'Gale', 'Heath', 'Iris', 'Juno'];
const FAMILY = ['Sample', 'Fixture', 'Mockford', 'Testwell', 'Placeholder', 'Synthetic', 'Example'];

const DAY_MS = 86_400_000;
const DEFAULT_START = Date.UTC(2026, 0, 1);

/**
 * The tree: one top leader, one head per department under them, then
 * `levels - 1` further management levels of two managers each, then
 * `engineersPerTeam` engineers under every lowest-level manager. Records come
 * back in tree order, managers before their reports.
 *
 * With `reorgOn` and at least two departments, one seed-chosen team moves to
 * a lowest-level manager in another department on that date. Each mover gets
 * a second record. Nobody else changes.
 */
export function generateOrg(options: SyntheticOrgOptions): SyntheticPerson[] {
  const { seed, departments, levels, engineersPerTeam, reorgOn } = options;
  for (const [name, value] of Object.entries({ departments, levels, engineersPerTeam })) {
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`generateOrg: ${name} must be a positive integer, got ${String(value)}.`);
    }
  }

  const random = mulberry32(seed);
  const start = startDate(reorgOn);
  const people: SyntheticPerson[] = [];
  /** Lowest-level managers per department, with the engineers under each. */
  const teams: { lead: SyntheticPerson; members: SyntheticPerson[] }[] = [];

  const add = (managerId: string | null, departmentId: string): SyntheticPerson => {
    const n = people.length + 1;
    const employeeId = `syn-${String(seed)}-${String(n).padStart(3, '0')}`;
    const person: SyntheticPerson = {
      employeeId,
      ssoSubject: `sso-${employeeId}`,
      workEmail: `${employeeId}@example.com`,
      displayName: `${pick(GIVEN, random)} ${pick(FAMILY, random)} ${String(n)}`,
      departmentId,
      managerId,
      effectiveFrom: start,
    };
    people.push(person);
    return person;
  };

  const top = add(null, departmentId(seed, 1));
  for (let d = 1; d <= departments; d += 1) {
    const dept = departmentId(seed, d);
    let managers = [add(top.employeeId, dept)];
    for (let level = 2; level <= levels; level += 1) {
      managers = managers.flatMap((m) => [add(m.employeeId, dept), add(m.employeeId, dept)]);
    }
    for (const lead of managers) {
      const members = Array.from({ length: engineersPerTeam }, () => add(lead.employeeId, dept));
      teams.push({ lead, members });
    }
  }

  if (reorgOn !== undefined && departments > 1) {
    const moving = pick(teams, random);
    const elsewhere = teams.filter((t) => t.lead.departmentId !== moving.lead.departmentId);
    const target = pick(elsewhere, random).lead;
    for (const member of moving.members) {
      people.push({
        ...member,
        managerId: target.employeeId,
        departmentId: target.departmentId,
        effectiveFrom: reorgOn,
      });
    }
  }
  return people;
}

/**
 * The org as a roster CSV, in the columns services/api's CSV directory source
 * reads. For feeding the directory-sync job the way an operator would.
 */
export function rosterCsv(people: readonly SyntheticPerson[]): string {
  const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
  const lines = people.map((p) =>
    [
      p.employeeId,
      p.ssoSubject ?? '',
      p.workEmail,
      p.displayName,
      p.departmentId,
      p.managerId ?? '',
      p.effectiveFrom.toISOString().slice(0, 10),
    ]
      .map(quote)
      .join(','),
  );
  const header =
    'employee_id,sso_subject,work_email,display_name,department_id,manager_id,effective_from';
  return `${[header, ...lines].join('\n')}\n`;
}

function departmentId(seed: number, n: number): string {
  return `syn-${String(seed)}-dept-${String(n)}`;
}

/** Everyone starts on a fixed day, moved back when the reorg would not come after it. */
function startDate(reorgOn: Date | undefined): Date {
  if (reorgOn === undefined || reorgOn.getTime() > DEFAULT_START) return new Date(DEFAULT_START);
  return new Date(reorgOn.getTime() - 365 * DAY_MS);
}

function pick<T>(items: readonly T[], random: () => number): T {
  const item = items[Math.floor(random() * items.length)];
  if (item === undefined) throw new Error('generateOrg: nothing to pick from.');
  return item;
}

/** Small seeded generator. Math.random cannot be seeded, and tests must reproduce. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}
