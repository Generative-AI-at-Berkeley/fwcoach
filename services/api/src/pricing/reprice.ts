import type pg from 'pg';

import { PostgresPriceBook } from './postgres-price-book.js';
import {
  TokenClass,
  UnpricedReason,
  type PriceBook,
  type PricedUsage,
  type Usage,
} from './price-book.js';

/** The part of a `request_rollup_daily` row that pricing reads. Numerics as text. */
export interface RollupUsage {
  harness: string;
  modelId: string | null;
  requests: string;
  requestsWithTokens: string;
  tokens: Partial<Record<TokenClass, string>>;
  credits: string | null;
}

/** The cost columns of a `request_rollup_daily` row. */
export interface RollupCost {
  /** Null when nothing on the row could be priced. Never zero as a stand-in. */
  costUsd: string | null;
  /** Share of the row's requests whose usage had a price, 0 to 1. */
  coverage: number;
  /** The price_book rows used, so the cost can be explained later. */
  priceIds: string[];
  reason: UnpricedReason | null;
}

/**
 * Which usage on a rollup row is billed. A harness that reports credits
 * bills in credits, so its tokens are not priced as well: that would count
 * the same work twice. Credits are keyed by harness, which is the provider.
 * Null when the row has nothing in a unit a price applies to: no credits,
 * and no per-class token counts (a bare total cannot be priced, because
 * input and output cost different amounts).
 */
export function billableUsage(row: RollupUsage): Usage | null {
  if (row.credits !== null) {
    return { kind: 'credits', provider: row.harness, credits: row.credits };
  }
  if (row.modelId !== null && Object.keys(row.tokens).length > 0) {
    return { kind: 'tokens', model: row.modelId, tokens: row.tokens };
  }
  return null;
}

export async function priceRollupRow(
  row: RollupUsage,
  day: string,
  book: PriceBook,
): Promise<RollupCost> {
  const usage = billableUsage(row);
  if (usage === null) {
    return { costUsd: null, coverage: 0, priceIds: [], reason: UnpricedReason.UsageNotMeasured };
  }
  const priced = await book.price(usage, new Date(`${day}T00:00:00Z`));
  return {
    costUsd: priced.costUsd,
    coverage: priced.coverage * measuredShare(row, usage),
    priceIds: priceIds(priced),
    reason: priced.reason ?? null,
  };
}

/**
 * Token counts exist only for the requests the harness measured. The rest of
 * the row's requests have no cost, so they lower coverage. Credits are a
 * total for the row and carry no such count.
 */
function measuredShare(row: RollupUsage, usage: Usage): number {
  const requests = Number(row.requests);
  if (usage.kind !== 'tokens' || requests === 0) return 1;
  return Number(row.requestsWithTokens) / requests;
}

function priceIds(priced: PricedUsage): string[] {
  return [...new Set(priced.lines.map((line) => line.price.id))];
}

interface RollupRow {
  engineer_id: string;
  harness: string;
  model_id: string | null;
  requests: string;
  requests_with_tokens: string;
  tokens_input: string | null;
  tokens_output: string | null;
  tokens_cache_read: string | null;
  tokens_cache_write: string | null;
  credits: string | null;
}

function toUsage(row: RollupRow): RollupUsage {
  const tokens: Partial<Record<TokenClass, string>> = {};
  if (row.tokens_input !== null) tokens[TokenClass.Input] = row.tokens_input;
  if (row.tokens_output !== null) tokens[TokenClass.Output] = row.tokens_output;
  if (row.tokens_cache_read !== null) tokens[TokenClass.CacheRead] = row.tokens_cache_read;
  if (row.tokens_cache_write !== null) tokens[TokenClass.CacheWrite] = row.tokens_cache_write;
  return {
    harness: row.harness,
    modelId: row.model_id,
    requests: row.requests,
    requestsWithTokens: row.requests_with_tokens,
    tokens,
    credits: row.credits,
  };
}

/**
 * Writes the cost columns of every rollup row for one UTC day, from the
 * price book as it is now. It reads and writes rollup rows only: raw events
 * are not touched, which is what makes a price change safe to apply.
 *
 * Runs on the caller's transaction, so the rollup job prices the rows it
 * just rebuilt before anyone can read them. Resolves to the rows priced.
 */
export async function priceRollupDay(client: pg.PoolClient, day: string): Promise<number> {
  const book = await PostgresPriceBook.load(client);
  const { rows } = await client.query<RollupRow>(
    `select engineer_id, harness, model_id, requests::text, requests_with_tokens::text,
       tokens_input::text, tokens_output::text, tokens_cache_read::text,
       tokens_cache_write::text, credits::text
     from app.request_rollup_daily where day = $1`,
    [day],
  );
  if (rows.length === 0) return 0;
  const costs = await Promise.all(rows.map((row) => priceRollupRow(toUsage(row), day, book)));
  // One statement for the day. The arrays line up by position, and model_id
  // can be null, so it is matched with "is not distinct from".
  const result = await client.query(
    `update app.request_rollup_daily r
     set cost_usd = u.cost_usd::numeric, cost_coverage = u.coverage,
       cost_price_ids = u.price_ids::bigint[], cost_unpriced_reason = u.reason
     from unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::float8[], $7::text[], $8::text[])
       as u(engineer_id, harness, model_id, cost_usd, coverage, price_ids, reason)
     where r.day = $1 and r.engineer_id = u.engineer_id and r.harness = u.harness
       and r.model_id is not distinct from u.model_id`,
    [
      day,
      rows.map((r) => r.engineer_id),
      rows.map((r) => r.harness),
      rows.map((r) => r.model_id),
      costs.map((c) => c.costUsd),
      costs.map((c) => c.coverage),
      costs.map((c) => `{${c.priceIds.join(',')}}`),
      costs.map((c) => c.reason),
    ],
  );
  return result.rowCount ?? 0;
}
