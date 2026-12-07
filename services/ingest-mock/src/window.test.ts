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

  it('compares instants, so an offset does not move the boundary', () => {
    // 2026-12-07T13:00+02:00 is 11:00 UTC, inside the day ahead.
    expect(outsideWindow('2026-12-07T13:00:00+02:00', now)).toBe(false);
  });
});
