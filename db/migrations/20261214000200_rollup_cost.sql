-- migrate:up

-- Cost lives on the rollup row (ADR 0005). The rollup job fills these from
-- app.price_book after it rebuilds a day, and again when a price changes.
-- All nullable with no default, so adding them does not rewrite the table.
alter table app.request_rollup_daily
  -- Null when nothing on the row could be priced. Never 0 as a stand-in.
  add column cost_usd numeric,
  -- Share of the row's requests whose usage had a price, 0 to 1. Null until
  -- the row has been priced once.
  add column cost_coverage numeric,
  -- The price_book rows used, so ?explain=true can show them.
  add column cost_price_ids bigint[],
  -- Why some or all of the row has no cost: no_price_for_model,
  -- no_credit_rate, no_gpu_config or usage_not_measured.
  add column cost_unpriced_reason text;

-- The rollup worker prices rows it has already written. It may change the
-- cost columns and nothing else, so a repricing bug cannot alter usage.
grant update (cost_usd, cost_coverage, cost_price_ids, cost_unpriced_reason)
  on app.request_rollup_daily to fwcoach_rollup;
grant select on app.price_book, app.model_alias to fwcoach_rollup;

-- migrate:down

revoke select on app.price_book, app.model_alias from fwcoach_rollup;
alter table app.request_rollup_daily
  drop column cost_usd,
  drop column cost_coverage,
  drop column cost_price_ids,
  drop column cost_unpriced_reason;
