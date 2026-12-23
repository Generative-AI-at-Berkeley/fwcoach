import { api } from '@fwcoach/contracts';
import type pg from 'pg';
import { z } from 'zod';

import { add, formatDecimal, parseDecimal, ZERO } from './decimal.js';
import { costOf } from './price.js';
import { PriceKind, TokenClass, type PriceRow } from './price-book.js';

/**
 * Cost totals for the report routes, read from the cost columns the rollup
 * job writes on `request_rollup_daily` (ADR 0005). Nothing here prices
 * usage: a total is a sum of rows already priced, so it always agrees with
 * what a price change last recomputed.
 */

/** The cost part of a group of rollup rows. Numerics as text, so money stays exact. */
export interface CostFacts {
  /** Sum of the rows' `cost_usd`. Null when no row had a cost. */
  costUsd: string | null;
  requests: number;
  /** Requests weighted by each row's `cost_coverage`. A row not yet priced counts as 0. */
  pricedRequests: number;
}

/**
 * Requests on unpriced rollup rows that share a day, harness and reason.
 * The same rows that make up the total, so each route filters them as it
 * groups its totals.
 */
export interface UnpricedRequests {
  day: string;
  harness: string;
  reason: api.UnpricedReason;
  requests: number;
}

/**
 * Adds groups into one total. Coverage is the request-weighted share of
 * usage that had a price, so a gap never reads as zero cost. With no
 * requests at all there is nothing priced: coverage 0, cost null.
 *
 * `unpriced` must cover the same rows as `facts`. A null cost carries the
 * reason behind most of its unpriced requests.
 */
export function costTotal(
  facts: readonly CostFacts[],
  unpriced: readonly UnpricedRequests[],
  explain?: api.CostLine[],
): api.Cost {
  const known = facts.flatMap((fact) => (fact.costUsd === null ? [] : [fact.costUsd]));
  const requests = facts.reduce((n, fact) => n + fact.requests, 0);
  const priced = facts.reduce((n, fact) => n + fact.pricedRequests, 0);
  const total = known.reduce((sum, cost) => add(sum, parseDecimal(cost)), ZERO);
  const reason = known.length === 0 ? mainReason(unpriced) : undefined;
  return {
    costUsd: known.length === 0 ? null : Number(formatDecimal(total)),
    // Each row's coverage is at most 1, so this only clamps float error.
    costCoverage: requests === 0 ? 0 : Math.min(1, priced / requests),
    ...(reason === undefined ? {} : { unpricedReason: reason }),
    ...(explain === undefined ? {} : { explain }),
  };
}

const REASONS = Object.values(api.UnpricedReason);

/**
 * The reason with the most requests behind it. A tie goes to the reason
 * declared first, so the answer does not depend on row order. Undefined
 * when no row recorded a reason.
 */
export function mainReason(unpriced: readonly UnpricedRequests[]): api.UnpricedReason | undefined {
  const requests = new Map<api.UnpricedReason, number>();
  for (const slice of unpriced) {
    requests.set(slice.reason, (requests.get(slice.reason) ?? 0) + slice.requests);
  }
  let best: api.UnpricedReason | undefined;
  for (const reason of REASONS) {
    const n = requests.get(reason);
    if (n !== undefined && (best === undefined || n > (requests.get(best) ?? 0))) best = reason;
  }
  return best;
}

const UnpricedRow = z.object({
  day: z.iso.date(),
  harness: z.string(),
  // A reason the contract does not know means a migration and the code disagree. Fail loudly.
  reason: z.enum(api.UnpricedReason),
  requests: z.number().nonnegative(),
});

/**
 * Requests on the unpriced rollup rows of `member` (a CTE body over
 * `(day, engineer_id)`, with its parameters), per day, harness and reason.
 * A row the rollup job has not priced yet has no reason and is left out.
 */
export async function readUnpricedRequests(
  client: pg.PoolClient,
  member: string,
  params: readonly unknown[],
): Promise<UnpricedRequests[]> {
  const { rows } = await client.query(
    `with member as (${member})
     select r.day::text as day, r.harness, r.cost_unpriced_reason as reason,
       sum(r.requests)::float8 as requests
     from app.request_rollup_daily r
     join member m using (day, engineer_id)
     where r.cost_usd is null and r.cost_unpriced_reason is not null
     group by r.day, r.harness, r.cost_unpriced_reason`,
    [...params],
  );
  return z.array(UnpricedRow).parse(rows);
}

/** One explain line before it is merged into a total, tagged with the day and harness it came from. */
export interface HarnessCostLine {
  day: string;
  harness: string;
  line: api.CostLine;
}

interface LineRow {
  day: string;
  harness: string;
  id: string;
  kind: PriceRow['kind'];
  key: string;
  token_class: PriceRow['tokenClass'];
  unit_price_usd: string;
  unit: PriceRow['unit'];
  source: string;
  effective_from: string;
  effective_to: string | null;
  /** Null only if a stored price id does not match the row's usage, which is a bug. */
  quantity: string | null;
}

/**
 * The quantity a price row priced on a rollup row: the credits for a credit
 * price, the token class's count for a token price. Mirrors `billableUsage`
 * in reprice.ts. The values are constants, never request input.
 */
const pricedQuantity = `case
  when p.kind = '${PriceKind.Credit}' then r.credits
  when p.token_class = '${TokenClass.Input}' then r.tokens_input
  when p.token_class = '${TokenClass.Output}' then r.tokens_output
  when p.token_class = '${TokenClass.CacheRead}' then r.tokens_cache_read
  when p.token_class = '${TokenClass.CacheWrite}' then r.tokens_cache_write
  end`;

/**
 * The `?explain=true` lines for the rollup rows of `member` (a CTE body over
 * `(day, engineer_id)`, with its parameters), per day, harness and price row.
 * Uses the price ids stored with each row's cost, so the lines add up to the
 * stored cost even if a newer price has not been applied yet.
 */
export async function readCostLines(
  client: pg.PoolClient,
  member: string,
  params: readonly unknown[],
): Promise<HarnessCostLine[]> {
  const { rows } = await client.query<LineRow>(
    `with member as (${member})
     select r.day::text as day, r.harness, p.id::text as id, p.kind, p.key, p.token_class,
       p.unit_price_usd::text as unit_price_usd, p.unit, p.source,
       p.effective_from::text as effective_from, p.effective_to::text as effective_to,
       sum(${pricedQuantity})::text as quantity
     from app.request_rollup_daily r
     join member m using (day, engineer_id)
     join app.price_book p on p.id = any(r.cost_price_ids)
     group by r.day, r.harness, p.id
     order by r.day, r.harness, p.id`,
    [...params],
  );
  return rows.map((row) => {
    if (row.quantity === null) {
      throw new Error(`Price ${row.id} is on a rollup row with no ${row.kind} quantity to price.`);
    }
    const price: PriceRow = {
      id: row.id,
      kind: row.kind,
      key: row.key,
      tokenClass: row.token_class,
      unitPriceUsd: row.unit_price_usd,
      unit: row.unit,
      source: row.source,
      effectiveFrom: row.effective_from,
      effectiveTo: row.effective_to,
    };
    const cost = costOf(parseDecimal(row.quantity), price);
    return {
      day: row.day,
      harness: row.harness,
      line: { price, quantity: row.quantity, costUsd: formatDecimal(cost) },
    };
  });
}

/** Merges lines that share a price row, for a total across harnesses. Sorted by price id. */
export function mergeCostLines(lines: readonly HarnessCostLine[]): api.CostLine[] {
  const byPrice = new Map<string, api.CostLine>();
  for (const { line } of lines) {
    const seen = byPrice.get(line.price.id);
    byPrice.set(
      line.price.id,
      seen === undefined
        ? line
        : {
            price: line.price,
            quantity: formatDecimal(add(parseDecimal(seen.quantity), parseDecimal(line.quantity))),
            costUsd: formatDecimal(add(parseDecimal(seen.costUsd), parseDecimal(line.costUsd))),
          },
    );
  }
  return [...byPrice.values()].sort((a, b) => compareIds(a.price.id, b.price.id));
}

function compareIds(a: string, b: string): number {
  const diff = BigInt(a) - BigInt(b);
  return diff === 0n ? 0 : diff < 0n ? -1 : 1;
}
