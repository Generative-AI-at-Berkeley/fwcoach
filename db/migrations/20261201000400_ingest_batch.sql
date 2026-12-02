-- migrate:up

-- One row per upload the ingest path processed, written in the same
-- transaction as its events. Fleet health (BE-4) reads it for acceptance and
-- duplicate rates, and the e2e suite reads it to tell a replay from new data.
--
-- Partitioned by month on received_at and kept 13 months, like app.event.
-- At one upload per device every five minutes this grows by millions of rows
-- a month, so it needs a retention plan, and dropping a month is the cheap
-- one. app.ingest_rejection is partitioned the same way and goes first.
create table app.ingest_batch (
  id uuid not null default gen_random_uuid(),
  -- From the verified credential. The foreign key to app.device is added
  -- once the device flow creates device rows for every uploader.
  device_id text not null,
  agent_version text,
  -- The request ID from the response header, so a batch row and its log line
  -- can be matched.
  request_id text,
  received_at timestamptz not null default now(),
  records bigint not null,
  accepted bigint not null,
  -- Already stored under the same msg_id. Normal on retries, not an error.
  duplicates bigint not null,
  rejected bigint not null,
  status text not null generated always as (
    case
      when rejected = 0 then 'ok'
      when accepted + duplicates = 0 then 'rejected'
      else 'partial'
    end
  ) stored,
  -- A unique key on a partitioned table must include the partition key.
  primary key (id, received_at),
  constraint ingest_batch_counts_nonnegative
    check (records >= 0 and accepted >= 0 and duplicates >= 0 and rejected >= 0),
  constraint ingest_batch_counts_add_up check (accepted + duplicates + rejected = records)
) partition by range (received_at);

comment on table app.ingest_batch is
  'One row per processed upload with its record counts. Monthly partitions, kept 13 months. See docs/data-model.md.';

-- Fleet health reads a time window across all devices, and one device's
-- recent uploads.
create index ingest_batch_received_at on app.ingest_batch (received_at);
create index ingest_batch_device_received on app.ingest_batch (device_id, received_at desc);

-- migrate:down

-- Dropping the parent drops every partition with it.
drop table app.ingest_batch;
