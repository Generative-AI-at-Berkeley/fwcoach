import type { SyntheticPerson } from '@fwcoach/testkit';

const id = (n: number) => `E9${String(n).padStart(3, '0')}`;

function person(n: number, departmentId: string, manager: number | null): SyntheticPerson {
  return {
    employeeId: id(n),
    ssoSubject: null,
    workEmail: `synthetic.engineer${String(n)}@example.com`,
    displayName: `Synthetic Engineer ${String(n)}`,
    departmentId,
    managerId: manager === null ? null : id(manager),
    effectiveFrom: new Date('2026-01-01T00:00:00Z'),
  };
}

/**
 * AG-1's stand-in for generateOrg until BE-2 lands it: the spec's minimum of
 * ten engineers across three departments, each with a head the others report
 * to. Invented names on example.com, never a real roster.
 */
export const FIXTURE_ORG: readonly SyntheticPerson[] = [
  person(1, 'dept-platform', null),
  person(2, 'dept-platform', 1),
  person(3, 'dept-platform', 1),
  person(4, 'dept-platform', 1),
  person(5, 'dept-payments', null),
  person(6, 'dept-payments', 5),
  person(7, 'dept-payments', 5),
  person(8, 'dept-mobile', null),
  person(9, 'dept-mobile', 8),
  person(10, 'dept-mobile', 8),
];
