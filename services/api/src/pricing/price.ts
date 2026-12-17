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
  type Decimal,
} from './decimal.js';
import {
  PriceKind,
  PriceUnit,
  TokenClass,
  UnpricedReason,
  type PricedUsage,
  type PriceLine,
  type PriceRow,
  type PriceTable,
  type Usage,
} from './price-book.js';

/** Decimal places kept when GPU seconds are turned into hours. */
const GPU_COST_SCALE = 12;
const SECONDS_PER_HOUR = 3600n;

/**
 * Prices one piece of usage on the UTC day of `at`. Pure: the same usage,
 * day and table always give the same answer, which is what lets a rollup be
 * repriced.
 *
 * A part with no price row in effect is left out of the cost and lowers
 * coverage. Cost is null only when no part could be priced.
 */
export function price(usage: Usage, at: Date, table: PriceTable): PricedUsage {
  const day = at.toISOString().slice(0, 10);
  switch (usage.kind) {
    case 'tokens': {
      const key = resolveModel(usage.model, table.aliases);
      const parts = Object.values(TokenClass).flatMap((tokenClass) => {
        const quantity = usage.tokens[tokenClass];
        if (quantity === undefined) return [];
        return [{ quantity, row: rowInEffect(table.rows, PriceKind.Token, key, tokenClass, day) }];
      });
      return priced(parts, UnpricedReason.NoPriceForModel);
    }
    case 'credits': {
      const row = rowInEffect(table.rows, PriceKind.Credit, usage.provider, null, day);
      return priced([{ quantity: usage.credits, row }], UnpricedReason.NoCreditRate);
    }
    case 'gpu': {
      const row = rowInEffect(table.rows, PriceKind.Gpu, usage.deployment, null, day);
      return priced([{ quantity: usage.gpuSeconds, row }], UnpricedReason.NoGpuConfig);
    }
    default:
      return unreachable(usage);
  }
}

/**
 * The reported ID's price key. One exact lookup, nothing else: no prefix
 * match, no case folding, no stripping a date suffix. An ID nobody listed
 * prices as itself, and is unpriced unless price_book has that exact key.
 */
export function resolveModel(model: string, aliases: ReadonlyMap<string, string>): string {
  return aliases.get(model) ?? model;
}

/**
 * The row that prices `day`: among rows for this kind, key and class whose
 * range covers the day, the latest `effectiveFrom`, then the highest id. A
 * day in a gap between rows, or before the first one, has no price.
 */
export function rowInEffect(
  rows: readonly PriceRow[],
  kind: PriceKind,
  key: string,
  tokenClass: TokenClass | null,
  day: string,
): PriceRow | undefined {
  let best: PriceRow | undefined;
  for (const row of rows) {
    if (row.kind !== kind || row.key !== key || row.tokenClass !== tokenClass) continue;
    if (row.effectiveFrom > day) continue;
    if (row.effectiveTo !== null && row.effectiveTo <= day) continue;
    if (best === undefined || supersedes(row, best)) best = row;
  }
  return best;
}

function supersedes(row: PriceRow, other: PriceRow): boolean {
  if (row.effectiveFrom !== other.effectiveFrom) return row.effectiveFrom > other.effectiveFrom;
  return BigInt(row.id) > BigInt(other.id);
}

interface Part {
  quantity: string;
  row: PriceRow | undefined;
}

function priced(parts: Part[], reasonWhenMissing: UnpricedReason): PricedUsage {
  const lines: PriceLine[] = [];
  let cost = ZERO;
  let total = ZERO;
  let covered = ZERO;
  // Usage with nothing in it cannot be called priced.
  let missing = parts.length === 0;
  for (const { quantity, row } of parts) {
    const amount = parseDecimal(quantity);
    total = add(total, amount);
    if (row === undefined) {
      missing = true;
      continue;
    }
    const lineCost = costOf(amount, row);
    cost = add(cost, lineCost);
    covered = add(covered, amount);
    lines.push({ price: row, quantity, costUsd: formatDecimal(lineCost) });
  }
  return {
    costUsd: lines.length === 0 ? null : formatDecimal(cost),
    // All-zero usage has no share to take. It counts as covered when every
    // part had a price row.
    coverage: isZero(total) ? (missing ? 0 : 1) : ratio(covered, total),
    lines,
    ...(missing ? { reason: reasonWhenMissing } : {}),
  };
}

/** The cost of `quantity` at one price row. Linear, so pricing a sum equals summing the prices, except GPU hours, which round. */
export function costOf(quantity: Decimal, row: PriceRow): Decimal {
  const amount = multiply(quantity, parseDecimal(row.unitPriceUsd));
  switch (row.unit) {
    case PriceUnit.Per1mTokens:
      return shiftRight(amount, 6);
    case PriceUnit.PerCredit:
      return amount;
    case PriceUnit.PerGpuHour:
      return divideRounded(amount, SECONDS_PER_HOUR, GPU_COST_SCALE);
    default:
      return unreachable(row.unit);
  }
}

function unreachable(value: never): never {
  throw new Error(`Unexpected value in pricing: ${JSON.stringify(value)}.`);
}
