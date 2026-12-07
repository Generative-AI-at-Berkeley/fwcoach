import { Harness, TelemetryEvent } from '@fwcoach/contracts';
import { describe, expect, it } from 'vitest';

import type { SyntheticPerson } from './org.js';
import { generateDay, OVERSIZED_BYTES } from './traffic.js';

const person = (n: number): SyntheticPerson => ({
  employeeId: `E${String(n).padStart(4, '0')}`,
  ssoSubject: null,
  workEmail: `engineer${String(n)}@example.com`,
  displayName: `Synthetic Engineer ${String(n)}`,
  departmentId: `D${String(n % 3)}`,
  managerId: null,
  effectiveFrom: new Date('2026-01-01T00:00:00Z'),
});
const people = [1, 2, 3, 4, 5].map(person);
const day = '2026-12-01';

const all = (seed = 7) => generateDay(people, day, seed).flatMap((d) => d.events);
const size = (e: TelemetryEvent) => Buffer.byteLength(JSON.stringify(e));

describe('generateDay', () => {
  it('is the same for the same seed and differs for another', () => {
    expect(generateDay(people, day, 7)).toEqual(generateDay(people, day, 7));
    expect(all(7).map((e) => e.occurred_at)).not.toEqual(all(8).map((e) => e.occurred_at));
  });

  it('gives each person one device, even one listed twice after a reorg', () => {
    const moved = { ...person(1), managerId: 'E0002', effectiveFrom: new Date('2026-06-01Z') };
    const traffic = generateDay([...people, moved], day, 7);
    expect(traffic.map((d) => d.employeeId)).toEqual(['E0001', 'E0002', 'E0003', 'E0004', 'E0005']);
  });

  it('emits only events the schema accepts, all on that day', () => {
    for (const event of all()) {
      expect(TelemetryEvent.safeParse(event).error?.issues ?? []).toEqual([]);
      expect(event.occurred_at.startsWith(day)).toBe(true);
    }
  });

  it('covers every harness, subagent runs and Kiro credits', () => {
    const events = all();
    const harnesses = new Set(events.map((e) => e.ext.fwcoach?.harness ?? e.source.ide));
    expect([...harnesses].sort()).toEqual(Object.values(Harness).sort());
    expect(events.some((e) => e.ext.fwcoach?.is_subagent === true)).toBe(true);
    expect(events.some((e) => e.ext.fwcoach?.credits !== undefined)).toBe(true);
  });

  it('includes duplicate event IDs and exactly one event over the size limit', () => {
    const events = all();
    expect(new Set(events.map((e) => e.event_id)).size).toBeLessThan(events.length);
    expect(events.filter((e) => size(e) > OVERSIZED_BYTES)).toHaveLength(1);
  });

  it('sends Kiro token usage with credits and no token counts, never zeros', () => {
    const kiro = all().filter(
      (e) => e.event_type === 'token_usage' && e.ext.fwcoach?.harness === Harness.Kiro,
    );
    expect(kiro.length).toBeGreaterThan(0);
    for (const event of kiro) {
      expect((event.data as { tokens: unknown }).tokens).toEqual({});
      expect(event.ext.fwcoach?.credits).toBeDefined();
    }
  });
});
