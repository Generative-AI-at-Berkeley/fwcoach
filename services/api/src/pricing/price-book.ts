/**
 * Turns usage into cost without hiding where the number came from (ADR 0005).
 *
 * - Token prices are per model and token class, effective-dated.
 * - Credits are stored as credits. A credit rate is used only when one with a
 *   known source exists for that provider and date. Otherwise cost is null,
 *   and the API says so, rather than inventing a conversion.
 * - Self-hosted models are priced from a GPU-hour rate per deployment.
 *
 * Changing a price recomputes rollups. It never rewrites raw events.
 *
 * Money and quantities are decimal strings here, the way Postgres returns
 * `numeric`, so nothing passes through a float before it is stored.
 */
export const TokenClass = {
  Input: 'input',
  Output: 'output',
  CacheRead: 'cache_read',
  CacheWrite: 'cache_write',
} as const;
export type TokenClass = (typeof TokenClass)[keyof typeof TokenClass];

export const PriceKind = { Token: 'token', Credit: 'credit', Gpu: 'gpu' } as const;
export type PriceKind = (typeof PriceKind)[keyof typeof PriceKind];

export const PriceUnit = {
  Per1mTokens: 'per_1m_tokens',
  PerCredit: 'per_credit',
  PerGpuHour: 'per_gpu_hour',
} as const;
export type PriceUnit = (typeof PriceUnit)[keyof typeof PriceUnit];

/** Why a slice of usage has no cost. */
export const UnpricedReason = {
  NoPriceForModel: 'no_price_for_model',
  NoCreditRate: 'no_credit_rate',
  NoGpuConfig: 'no_gpu_config',
  /** The rollup row has no credits and no per-class token counts to price. */
  UsageNotMeasured: 'usage_not_measured',
} as const;
export type UnpricedReason = (typeof UnpricedReason)[keyof typeof UnpricedReason];

/** One `app.price_book` row. */
export interface PriceRow {
  /** bigint in Postgres, so a string here. */
  id: string;
  kind: PriceKind;
  /** A model ID for token, a provider for credit, a deployment for gpu. */
  key: string;
  tokenClass: TokenClass | null;
  unitPriceUsd: string;
  unit: PriceUnit;
  source: string;
  /** UTC day, inclusive. */
  effectiveFrom: string;
  /** UTC day, exclusive. Null while still in effect. */
  effectiveTo: string | null;
}

/** Everything `price()` needs: the rows, and reported model ID to price_book key. */
export interface PriceTable {
  rows: readonly PriceRow[];
  aliases: ReadonlyMap<string, string>;
}

export type Usage =
  | { kind: 'tokens'; model: string; tokens: Partial<Record<TokenClass, string>> }
  | { kind: 'credits'; provider: string; credits: string }
  | { kind: 'gpu'; deployment: string; gpuSeconds: string };

/** One price row applied to one quantity. The lines of a priced usage sum to its cost. */
export interface PriceLine {
  price: PriceRow;
  /** In the usage's own unit: tokens, credits or GPU seconds. */
  quantity: string;
  costUsd: string;
}

export interface PricedUsage {
  /** Null when nothing could be priced. Never zero as a stand-in. */
  costUsd: string | null;
  /** Share of the quantity that had a price, 0 to 1. */
  coverage: number;
  lines: PriceLine[];
  /** Set when any part of the usage had no price. */
  reason?: UnpricedReason;
}

export interface PriceBook {
  price(usage: Usage, at: Date): Promise<PricedUsage>;
}
