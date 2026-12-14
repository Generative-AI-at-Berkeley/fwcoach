import { describe, expect, it } from 'vitest';

import {
  add,
  divideRounded,
  formatDecimal,
  isZero,
  multiply,
  parseDecimal,
  ratio,
  shiftRight,
  ZERO,
} from './decimal.js';

const d = parseDecimal;

describe('decimal', () => {
  it.each([
    ['0', '0'],
    ['12', '12'],
    ['12.50', '12.5'],
    ['0.000001', '0.000001'],
    ['123456789012345678901234567890.123456789', '123456789012345678901234567890.123456789'],
  ])('reads %s without losing a digit', (text, expected) => {
    expect(formatDecimal(d(text))).toBe(expected);
  });

  it.each(['', '-1', '+1', '1e3', '.5', '5.', '1,000', ' 1', 'NaN'])('rejects %j', (text) => {
    expect(() => parseDecimal(text)).toThrow(/Not a plain non-negative decimal/);
  });

  it('adds across different scales', () => {
    expect(formatDecimal(add(d('0.1'), d('0.2')))).toBe('0.3');
    expect(formatDecimal(add(d('1.005'), d('2')))).toBe('3.005');
    expect(formatDecimal(add(ZERO, d('7.50')))).toBe('7.5');
  });

  it('multiplies exactly', () => {
    expect(formatDecimal(multiply(d('12.53'), d('0.04')))).toBe('0.5012');
    expect(formatDecimal(multiply(d('3'), d('0')))).toBe('0');
  });

  it('shifts the decimal point without rounding', () => {
    expect(formatDecimal(shiftRight(d('3'), 6))).toBe('0.000003');
  });

  it('rounds half up when dividing', () => {
    expect(formatDecimal(divideRounded(d('1'), 3n, 4))).toBe('0.3333');
    expect(formatDecimal(divideRounded(d('2'), 3n, 4))).toBe('0.6667');
    expect(formatDecimal(divideRounded(d('1'), 8n, 2))).toBe('0.13');
    expect(formatDecimal(divideRounded(d('0.123456'), 1n, 2))).toBe('0.123456');
  });

  it('refuses to divide by zero or less', () => {
    expect(() => divideRounded(d('1'), 0n, 2)).toThrow(/positive/);
  });

  it('gives a share as a float and knows zero', () => {
    expect(ratio(d('750'), d('1000.0'))).toBe(0.75);
    expect(isZero(d('0.000'))).toBe(true);
    expect(isZero(d('0.001'))).toBe(false);
  });
});
