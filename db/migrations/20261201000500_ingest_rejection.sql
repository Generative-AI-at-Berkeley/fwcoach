-- migrate:up

-- Every record the ingest path did not store, and why. Never the payload:
-- only a hash of it, so a rejection can be matched to a collector's buffer
-- without the backend holding content it refused.
--
-- Append-only and unpartitioned. It carries no engineer ID and no content,
-- only reason codes and hashes, so the 13-month detail rule (ADR 0006) does
-- not apply. If that changes, partition it by received_at like app.event.
create table app.ingest_rejection (
  id bigint generated always as identity primary key,
  batch_id uuid not null references app.ingest_batch (id),
  device_id text not null,
  -- Position of the log record in the OTLP request, to match the
  -- partialSuccess message the collector received.
  record_index bigint not null,
  -- Null when the record could not be decoded far enough to read it.
  msg_id uuid,
  -- not_json is ours: base64 that does not decode to JSON. It points at a
  -- collector encoding bug, where invalid_schema points at format drift.
  reason text not null,
  payload_sha256 bytea not null,
  received_at timestamptz not null default now(),
  constraint ingest_rejection_reason
    check (reason in ('invalid_schema', 'not_base64', 'not_json', 'too_large')),
  constraint ingest_rejection_sha256_length check (octet_length(payload_sha256) = 32),
  constraint ingest_rejection_record_index check (record_index >= 0)
);

comment on table app.ingest_rejection is
  'Records not stored, with a reason code and a payload hash, never the payload. Append-only.';

-- Fleet health counts rejections by reason over a window, and the runbook
-- lists one batch's rejections.
create index ingest_rejection_received_at on app.ingest_rejection (received_at);
create index ingest_rejection_batch on app.ingest_rejection (batch_id);

select app.append_only('app.ingest_rejection');

-- migrate:down

-- The append_only triggers go with the table.
drop table app.ingest_rejection;
