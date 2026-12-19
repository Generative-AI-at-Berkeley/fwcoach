import { describe, expect, it } from 'vitest';

import {
  adoptionShare,
  formatCount,
  formatUnitPrice,
  formatUsd,
  formatUsdCents,
  NOT_MEASURED,
  NOT_PRICED,
} from '@/lib/format';

describe('format', () => {
  it('shows unknown as unknown, never as zero', () => {
    expect(formatCount(null)).toBe(NOT_MEASURED);
    expect(formatUsd(null)).toBe(NOT_PRICED);
    expect(formatCount(0)).toBe('0');
  });

  it('has no adoption share for a skill nobody installed', () => {
    expect(adoptionShare(0, 0)).toBeNull();
    expect(adoptionShare(0, 8)).toBe(0);
  });

  it('never shows a priced nonzero cost as $0', () => {
    expect(formatUsd(0.4)).toBe('$0.40');
    expect(formatUsd(0.003)).toBe('<$0.01');
    expect(formatUsd(12.5)).toBe('$12.50');
    expect(formatUsd(0)).toBe('$0');
    expect(formatUsd(1234.4)).toBe('$1,234');
  });

  it('never shows a priced cost line under a cent as $0.00', () => {
    expect(formatUsdCents('0.0012')).toBe('<$0.01');
    expect(formatUsdCents('0')).toBe('$0.00');
    expect(formatUsdCents('12.345')).toBe('$12.35');
  });

  it('shows a rate as the price book writes it, without trailing zeros', () => {
    expect(formatUnitPrice('3.000000')).toBe('$3');
    expect(formatUnitPrice('0.300000')).toBe('$0.3');
    expect(formatUnitPrice('15')).toBe('$15');
  });
});
