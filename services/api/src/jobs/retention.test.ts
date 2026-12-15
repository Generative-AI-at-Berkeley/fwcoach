import { describe, expect, it } from 'vitest';

import { retentionCutoff } from './retention.js';

describe('retentionCutoff', () => {
  it('is the start of the UTC month 13 months back', () => {
    expect(retentionCutoff(new Date('2026-12-09T12:00:00Z'))).toBe('2025-11-01');
    expect(retentionCutoff(new Date('2026-01-31T23:59:59Z'))).toBe('2024-12-01');
  });

  it('uses UTC, not the host time zone', () => {
    // Still 2026-12-31 in Los Angeles, already January in UTC.
    expect(retentionCutoff(new Date('2027-01-01T03:00:00Z'))).toBe('2025-12-01');
  });
});
