import { describe, expect, it } from 'vitest';

import { canSee, reportsTo, type ModelEdge } from './reference-model.js';

const REORG = '2026-06-01';
const BEFORE = '2026-05-31';

/** top leads ma and mb. a1 reports to ma, then to mb from the reorg. */
const EDGES: ModelEdge[] = [
  { engineerId: 'ma', managerId: 'top', validFrom: '2026-01-01', validTo: null },
  { engineerId: 'mb', managerId: 'top', validFrom: '2026-01-01', validTo: null },
  { engineerId: 'a1', managerId: 'ma', validFrom: '2026-01-01', validTo: REORG },
  { engineerId: 'a1', managerId: 'mb', validFrom: REORG, validTo: null },
  { engineerId: 'b1', managerId: 'mb', validFrom: '2026-01-01', validTo: null },
];

const engineer = (id: string) => ({ id, platformAdmin: false });

describe('reportsTo', () => {
  it('is true for a direct and a skip-level manager', () => {
    expect(reportsTo('mb', 'b1', REORG, EDGES)).toBe(true);
    expect(reportsTo('top', 'b1', REORG, EDGES)).toBe(true);
  });

  it('is false for a peer, a report looking up, another branch and yourself', () => {
    expect(reportsTo('a1', 'b1', REORG, EDGES)).toBe(false);
    expect(reportsTo('b1', 'mb', REORG, EDGES)).toBe(false);
    expect(reportsTo('ma', 'b1', REORG, EDGES)).toBe(false);
    expect(reportsTo('mb', 'mb', REORG, EDGES)).toBe(false);
  });

  it('switches manager on the reorg day, not before', () => {
    expect(reportsTo('ma', 'a1', BEFORE, EDGES)).toBe(true);
    expect(reportsTo('mb', 'a1', BEFORE, EDGES)).toBe(false);
    expect(reportsTo('ma', 'a1', REORG, EDGES)).toBe(false);
    expect(reportsTo('mb', 'a1', REORG, EDGES)).toBe(true);
  });

  it('is false before the first edge starts', () => {
    expect(reportsTo('top', 'ma', '2025-12-31', EDGES)).toBe(false);
  });

  it('ends on a cycle', () => {
    const cycle: ModelEdge[] = [
      { engineerId: 'x', managerId: 'y', validFrom: '2026-01-01', validTo: null },
      { engineerId: 'y', managerId: 'x', validFrom: '2026-01-01', validTo: null },
    ];
    expect(reportsTo('y', 'x', REORG, cycle)).toBe(true);
    expect(reportsTo('z', 'x', REORG, cycle)).toBe(false);
  });
});

describe('canSee', () => {
  it('lets an engineer see themselves and nobody beside or above them', () => {
    expect(canSee(engineer('a1'), 'a1', REORG, EDGES)).toBe(true);
    expect(canSee(engineer('a1'), 'b1', REORG, EDGES)).toBe(false);
    expect(canSee(engineer('a1'), 'mb', REORG, EDGES)).toBe(false);
  });

  it('lets a platform admin see anyone', () => {
    expect(canSee({ id: 'a1', platformAdmin: true }, 'top', REORG, EDGES)).toBe(true);
  });

  it('refuses a caller with no identity, admin role or not', () => {
    expect(canSee({ id: '', platformAdmin: true }, 'a1', REORG, EDGES)).toBe(false);
  });
});
