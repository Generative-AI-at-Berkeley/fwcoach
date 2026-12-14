-- migrate:up

-- Harnesses report the same model under different IDs (a dated snapshot, a
-- short alias). Each row says one reported ID is priced as one price_book
-- key. Matching is exact and explicit: an ID with no row here and no
-- price_book row is unpriced with a reason, never matched to a similar name.
create table app.model_alias (
  alias text primary key,
  price_key text not null,
  -- Where the claim "these are the same model" comes from.
  source text not null,
  created_at timestamptz not null default now(),
  constraint model_alias_not_self check (alias <> price_key),
  constraint model_alias_source_present check (btrim(source) <> ''),
  constraint model_alias_key_present check (btrim(price_key) <> '')
);

comment on table app.model_alias is
  'Maps a reported model ID to a price_book key. Exact match only. Insert-only.';

-- An alias is a fact about a model ID. Changing one would move past costs on
-- the next reprice without a trace, so it takes a migration.
select app.append_only('app.model_alias');

-- migrate:down

drop table app.model_alias;
