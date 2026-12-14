# 0005: Credits stay credits, cost is sourced or null

- Status: accepted
- Date: 2026-11-26
- Deciders: project leads

## Context

Kiro reports consumption in credits, not tokens. Some teams run self-hosted
models with no per-token price. The spec forbids converting credits into
made-up token counts. Prices change, and the dashboards will be read by
leaders making spending decisions.

## Decision

- Store usage in the unit the harness reported. Credits are recorded with
  their source and the time they were spent.
- Cost comes from a `price_book`: token prices per model and token class,
  credit rates per provider, GPU-hour rates for self-hosted deployments. Every
  row has a source and an effective date.
- If no sourced rate exists for that usage and date, cost is `null` with a
  reason, never `0` and never an estimate dressed as fact.
- The API and dashboards show credits and cost side by side and say plainly
  when cost could not be computed.
- Changing a price recomputes rollups. It never rewrites raw events.

## Consequences

- Totals can be partly unknown. The API returns coverage ("cost known for 82%
  of usage") alongside every cost total.
- The spec's check, reproducing a real invoice within 10% for one harness,
  becomes a test fixture once someone has a real bill to compare against.

## Implementation notes (BE-4)

Decided while building the price book. Each one keeps the rule above: a cost
is sourced or it is null.

- `price_book` and `model_alias` are insert-only. A price change is a new
  row. For a day, the row with the latest `effective_from` that covers it
  wins, and between two rows with the same start the higher `id` wins. That
  is how a wrong price is corrected without editing history.
- The default prices live in `db/seeds/price_book.json` and load with
  `pnpm --filter @fwcoach/api job prices <file>`. Every rate and alias names
  its source, and the file lists the assumptions behind it. A rate without a
  source does not parse and the table rejects it.
- The seed holds Anthropic first-party list prices only. It has no Kiro
  credit rate, no Cursor price and no GPU rate, because none could be tied
  to what Freshworks pays. Those costs stay null until someone adds a row
  with a source.
- Cache writes are priced at the 5 minute rate. Events do not record the
  cache lifetime, so where 1 hour caching is in use the cost is a lower
  bound. Claude Haiku 5.5 is unpriced because its price depends on prompt
  length, which rollups do not carry.
- Model IDs match exactly, after one lookup in `model_alias`. Bedrock and
  Vertex IDs are not aliased to first-party prices.
- Cost is stored on `request_rollup_daily` (`cost_usd`, `cost_coverage`,
  `cost_price_ids`, `cost_unpriced_reason`) and written by the rollup job
  right after it rebuilds a day. A new `price_book` row queues the days it
  covers in `rollup_dirty_day`, so the next rollup run reprices them. Raw
  events are never written.
- Coverage on a row is the share of its requests whose usage had a price. A
  total's coverage is the request-weighted average of its rows. Tokens and
  credits cannot be added together, and requests are the one unit every
  harness reports.
- A harness that reports credits is billed in credits. Its tokens, if it
  also reports them, are not priced, so the same work is not counted twice.
- A fourth reason, `usage_not_measured`, covers a row with no credits and no
  per-class token counts. A bare token total is not priced at a guessed mix.
- Days older than the raw event retention window cannot be rebuilt, so a
  price change that reaches back that far leaves their cost as last computed.
