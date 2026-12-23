import { describe, expect, it } from 'vitest';

import { outsideWindow } from './window.js';

const now = new Date('2026-12-06T12:00:00Z');

describe('outsideWindow', () => {
  it.each([
    ['2026-12-06T11:00:00Z', false],
    ['2025-11-06T12:00:00Z', false], // exactly 13 months back
    ['2025-11-06T11:59:59Z', true],
    ['2026-12-07T12:00:00Z', false], // exactly a day ahead
    ['2026-12-07T12:00:01Z', true],
    ['2100-01-01T00:00:00Z', true],
    ['1970-01-01T00:00:00Z', true],
  ])('%s outside is %s', (occurredAt, expected) => {
    expect(outsideWindow(occurredAt, now)).toBe(expected);
  });

  // 13 months before Dec 31 is Nov 30, not "Nov 31", which Date rolls over
  // to Dec 1 and would reject a day of events retention still keeps.
  it.each([
    ['2026-12-31T00:00:00Z', '2025-11-30T00:00:00Z'],
    ['2027-03-31T08:00:00Z', '2026-02-28T08:00:00Z'],
    ['2028-03-30T00:00:00Z', '2027-02-28T00:00:00Z'],
  ])('on %s the window starts at %s, clamped to the end of the month', (today, earliest) => {
    const at = new Date(today);
    expect(outsideWindow(earliest, at)).toBe(false);
    expect(outsideWindow(new Date(Date.parse(earliest) - 1).toISOString(), at)).toBe(true);
  });

  it('compares instants, so an offset does not move the boundary', () => {
    // 2026-12-07T13:00+02:00 is 11:00 UTC, inside the day ahead.
    expect(outsideWindow('2026-12-07T13:00:00+02:00', now)).toBe(false);
  });
});
