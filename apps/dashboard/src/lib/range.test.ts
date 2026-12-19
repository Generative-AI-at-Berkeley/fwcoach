import { describe, expect, it } from 'vitest';

import { lastDays, RangeEnd } from '@/lib/range';

const now = new Date('2026-12-19T09:04:00Z');

describe('lastDays', () => {
  it('stops at yesterday for rolled-up views', () => {
    expect(lastDays(7, now)).toEqual({ from: '2026-12-12', to: '2026-12-19' });
  });

  it('includes today for raw records, so a view made now is in the access log now', () => {
    expect(lastDays(7, now, RangeEnd.Today)).toEqual({ from: '2026-12-13', to: '2026-12-20' });
  });
});
