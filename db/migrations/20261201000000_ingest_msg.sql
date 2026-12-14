-- migrate:up

-- The de-duplication key for every event the pipeline accepts. It lives in
-- its own unpartitioned table because Postgres requires the partition key in
-- every unique index on a partitioned table, so app.event alone could only be
-- unique on (msg_id, occurred_at). A collector fix that re-sends the same
-- msg_id with a corrected timestamp would then be stored twice.
create table app.ingest_msg (
  msg_id uuid primary key,
  received_at timestamptz not null default now()
);

comment on table app.ingest_msg is
  'One row per accepted msg_id. Claimed before the app.event insert, in the same transaction. See docs/data-model.md.';

-- Serves the retention job, which prunes claims older than the event detail
-- window plus a margin (ADR 0006).
create index ingest_msg_received_at on app.ingest_msg (received_at);

-- migrate:down

drop table app.ingest_msg;
