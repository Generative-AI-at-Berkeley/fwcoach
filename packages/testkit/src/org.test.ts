import { describe, expect, it } from 'vitest';

import { generateOrg, type SyntheticOrgOptions } from './org.js';
import { orgRows } from './seed.js';

const REORG = new Date('2026-06-01T00:00:00Z');
const ACCEPTANCE: SyntheticOrgOptions = {
  seed: 7,
  departments: 3,
  levels: 2,
  engineersPerTeam: 3,
  reorgOn: REORG,
};

describe('generateOrg', () => {
  it('returns the same org for the same seed and a different one for another', () => {
    expect(generateOrg(ACCEPTANCE)).toEqual(generateOrg(ACCEPTANCE));
    expect(generateOrg({ ...ACCEPTANCE, seed: 8 })).not.toEqual(generateOrg(ACCEPTANCE));
  });

  it('meets the acceptance run: ten or more engineers, three departments, two levels', () => {
    const rows = orgRows(generateOrg(ACCEPTANCE));
    expect(rows.engineers.length).toBeGreaterThanOrEqual(10);
    expect(rows.orgUnits).toHaveLength(3);

    const managerOf = new Map(
      rows.managerEdges.filter((e) => e.validTo === null).map((e) => [e.engineerId, e.managerId]),
    );
    const depth = (id: string): number => {
      const manager = managerOf.get(id);
      return manager === undefined ? 0 : 1 + depth(manager);
    };
    // Top leader, two management levels, then engineers.
    expect(Math.max(...rows.engineers.map((e) => depth(e.employeeId)))).toBe(3);
  });

  it('is obviously synthetic', () => {
    for (const person of generateOrg(ACCEPTANCE)) {
      expect(person.workEmail).toMatch(/^syn-7-\d{3}@example\.com$/);
      expect(person.employeeId).toMatch(/^syn-7-\d{3}$/);
    }
  });

  it('moves one whole team to a manager in another department on the reorg date', () => {
    const people = generateOrg(ACCEPTANCE);
    const moved = people.filter((p) => p.effectiveFrom.getTime() === REORG.getTime());
    expect(moved).toHaveLength(ACCEPTANCE.engineersPerTeam);

    const before = (id: string) =>
      people.find((p) => p.employeeId === id && p.effectiveFrom.getTime() < REORG.getTime());
    const oldManagers = new Set(moved.map((p) => before(p.employeeId)?.managerId));
    const newManagers = new Set(moved.map((p) => p.managerId));
    expect(oldManagers.size).toBe(1);
    expect(newManagers.size).toBe(1);
    expect(newManagers).not.toEqual(oldManagers);
    for (const p of moved) expect(p.departmentId).not.toBe(before(p.employeeId)?.departmentId);

    const edges = orgRows(people).managerEdges.filter((e) =>
      moved.some((p) => p.employeeId === e.engineerId),
    );
    expect(edges.filter((e) => e.validTo?.getTime() === REORG.getTime())).toHaveLength(3);
    expect(edges.filter((e) => e.validTo === null)).toHaveLength(3);
  });

  it('has no reorg without a date, and one record per person', () => {
    const { reorgOn: _reorgOn, ...noReorg } = ACCEPTANCE;
    const people = generateOrg(noReorg);
    expect(new Set(people.map((p) => p.employeeId)).size).toBe(people.length);
  });

  it('starts everyone before a reorg dated earlier than the default start', () => {
    const early = new Date('2025-03-01T00:00:00Z');
    const people = generateOrg({ ...ACCEPTANCE, reorgOn: early });
    const starts = people.filter((p) => p.effectiveFrom.getTime() !== early.getTime());
    for (const p of starts) expect(p.effectiveFrom.getTime()).toBeLessThan(early.getTime());
  });

  it('refuses sizes that cannot make an org', () => {
    expect(() => generateOrg({ ...ACCEPTANCE, departments: 0 })).toThrow(/departments/);
  });
});
