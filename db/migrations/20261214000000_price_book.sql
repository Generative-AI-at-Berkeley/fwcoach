-- migrate:up

-- What a unit of usage costs, and where that number came from (ADR 0005).
-- Reference data, not per-engineer, so no row-level security.
--
-- Insert-only. A price change is a new row, so the ids a rollup recorded in
-- cost_price_ids keep meaning what they meant when the cost was computed.
-- For a day D the row in effect is the one with the latest effective_from
-- that covers D. Two rows with the same effective_from: the higher id wins,
-- which is how a wrong price gets corrected without an update.
create table app.price_book (
  id bigint generated always as identity primary key,
  kind text not null,
  -- A model ID for token, a provider for credit, a deployment for gpu.
  key text not null,
  token_class text,
  -- numeric, never float: these multiply into money.
  unit_price_usd numeric not null,
  unit text not null,
  -- A URL or a document name. A price nobody can trace is not allowed in.
  source text not null,
  effective_from date not null,
  -- Exclusive. Null means still in effect.
  effective_to date,
  created_at timestamptz not null default now(),
  constraint price_book_kind check (kind in ('token', 'credit', 'gpu')),
  constraint price_book_token_class check (
    -- "is not null" is needed: a check passes on null, and "in" over null is null.
    (kind = 'token' and token_class is not null
      and token_class in ('input', 'output', 'cache_read', 'cache_write'))
    or (kind <> 'token' and token_class is null)
  ),
  constraint price_book_unit check (
    (kind = 'token' and unit = 'per_1m_tokens')
    or (kind = 'credit' and unit = 'per_credit')
    or (kind = 'gpu' and unit = 'per_gpu_hour')
  ),
  -- Zero is allowed and means free. Unknown is no row at all.
  constraint price_book_price_nonnegative check (unit_price_usd >= 0),
  constraint price_book_source_present check (btrim(source) <> ''),
  constraint price_book_key_present check (btrim(key) <> ''),
  constraint price_book_dates check (effective_to is null or effective_to > effective_from)
);

comment on table app.price_book is
  'Sourced, effective-dated prices for tokens, credits and GPU hours. Insert-only. See docs/decisions/0005-credits-and-cost.md.';

create index price_book_lookup on app.price_book (kind, key, token_class, effective_from desc);

select app.append_only('app.price_book');

-- migrate:down

drop table app.price_book;
