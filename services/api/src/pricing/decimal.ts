/**
 * Exact decimal arithmetic for money, on the strings Postgres returns for
 * `numeric`. A value is `coef / 10^scale`. Nothing here goes through a float,
 * so a cost computed in the service equals the same sum done in SQL.
 */
export interface Decimal {
  coef: bigint;
  scale: number;
}

// No sign: prices and quantities are never negative, so a minus is a bug upstream.
const PLAIN = /^\d+(\.\d+)?$/;

export function parseDecimal(text: string): Decimal {
  if (!PLAIN.test(text)) throw new Error(`Not a plain non-negative decimal: "${text}".`);
  const dot = text.indexOf('.');
  return { coef: BigInt(text.replace('.', '')), scale: dot === -1 ? 0 : text.length - dot - 1 };
}

export const ZERO: Decimal = { coef: 0n, scale: 0 };

export function add(a: Decimal, b: Decimal): Decimal {
  const scale = Math.max(a.scale, b.scale);
  return { coef: rescale(a, scale) + rescale(b, scale), scale };
}

export function multiply(a: Decimal, b: Decimal): Decimal {
  return { coef: a.coef * b.coef, scale: a.scale + b.scale };
}

/** Divides by 10^digits. Exact: only the scale moves. */
export function shiftRight(a: Decimal, digits: number): Decimal {
  return { coef: a.coef, scale: a.scale + digits };
}

/**
 * Divides by an integer, rounding half up at `scale` places. The one inexact
 * step in pricing: GPU seconds to hours.
 */
export function divideRounded(a: Decimal, divisor: bigint, scale: number): Decimal {
  if (divisor <= 0n) throw new Error('Divisor must be positive.');
  const target = Math.max(a.scale, scale);
  // Work one digit past the target scale, then round that digit away.
  const quotient = (rescale(a, target) * 10n) / divisor;
  return { coef: (quotient + 5n) / 10n, scale: target };
}

export function isZero(a: Decimal): boolean {
  return a.coef === 0n;
}

/** a / b as a float, for a share such as coverage. Never for money. */
export function ratio(a: Decimal, b: Decimal): number {
  const scale = Math.max(a.scale, b.scale);
  return Number(rescale(a, scale)) / Number(rescale(b, scale));
}

/** Plain decimal text without trailing zeros, ready for a `numeric` parameter. */
export function formatDecimal(a: Decimal): string {
  const digits = a.coef.toString().padStart(a.scale + 1, '0');
  const whole = digits.slice(0, digits.length - a.scale);
  const fraction = digits.slice(digits.length - a.scale).replace(/0+$/, '');
  return fraction === '' ? whole : `${whole}.${fraction}`;
}

function rescale(a: Decimal, scale: number): bigint {
  return a.coef * 10n ** BigInt(scale - a.scale);
}
