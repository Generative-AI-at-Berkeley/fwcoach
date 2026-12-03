-- migrate:up

-- Every record the ingest path did not store, and why. Never the payload:
-- only a hash of it, so a rejection can be matched to a collector's buffer
-- without the backend holding content it refused.
--
-- Append-only: no row is ever updated or deleted. Partitioned by month on
-- received_at like its batch, so the retention job can drop a whole month
-- after 13 months without breaking that. A partition drop is DDL, not a
-- delete, so the append_only trigger does not fire.
--
-- Retention order for one month, because of the foreign key:
--   1. drop table app.ingest_rejection_YYYY_MM
--   2. alter table app.ingest_batch detach partition app.ingest_batch_YYYY_MM
--   3. drop table app.ingest_batch_YYYY_MM
-- A plain drop of a batch partition fails while the foreign key exists, even
-- when nothing references it. Never use drop ... cascade there: it removes
-- the foreign key from the parent as well.
create table app.ingest_rejection (
  -- uuid rather than an identity column: identity columns on partitioned
  -- tables need Postgres 17, and local development may still be on 16.
  id uuid not null default gen_random_uuid(),
  batch_id uuid not null,
  -- Must equal the batch's received_at. Both default to now(), which is fixed
  -- for the transaction, so a rejection always lands in its batch's month.
  received_at timestamptz not null default now(),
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
  primary key (id, received_at),
  -- Checked at commit, not per statement: the store writes the batch row
  -- last, once its counts are known.
  constraint ingest_rejection_batch foreign key (batch_id, received_at)
    references app.ingest_batch (id, received_at) deferrable initially deferred,
  constraint ingest_rejection_reason
    check (reason in ('invalid_schema', 'not_base64', 'not_json', 'too_large')),
  constraint ingest_rejection_sha256_length check (octet_length(payload_sha256) = 32),
  constraint ingest_rejection_record_index check (record_index >= 0)
) partition by range (received_at);

comment on table app.ingest_rejection is
  'Records not stored, with a reason code and a payload hash, never the payload. Append-only, monthly partitions, kept 13 months.';

-- Fleet health counts rejections by reason over a window, and the runbook
-- lists one batch's rejections.
create index ingest_rejection_received_at on app.ingest_rejection (received_at);
create index ingest_rejection_batch on app.ingest_rejection (batch_id);

select app.append_only('app.ingest_rejection');

-- Creates the monthly partitions of app.ingest_batch and app.ingest_rejection
-- covering [from_month, from_month + months). Idempotent. Security definer for
-- the same reason as app.ensure_event_partitions: the service user does not
-- own these tables. It takes only a date and an int.
create function app.ensure_ingest_log_partitions(from_month date, months int default 1)
returns int
language plpgsql
security definer
set search_path = pg_catalog, app
as $$
declare
  start_month date := date_trunc('month', from_month)::date;
  part_start date;
  parent text;
  part_name text;
  created int := 0;
begin
  if months < 1 or months > 24 then
    raise exception 'months must be between 1 and 24, got %.', months
      using hint = 'Create partitions a few months at a time.';
  end if;
  for i in 0 .. months - 1 loop
    part_start := (start_month + make_interval(months => i))::date;
    -- Batch first: a rejection partition's rows reference its batch month.
    foreach parent in array array['ingest_batch', 'ingest_rejection'] loop
      part_name := format('%s_%s', parent, to_char(part_start, 'YYYY_MM'));
      -- Same double-checked pattern as app.ensure_event_partitions: no lock
      -- when the partition exists; when it looks missing, lock, then let the
      -- create be the second check, since to_regclass can still report it
      -- missing after another caller committed it during the lock wait.
      if to_regclass(format('app.%I', part_name)) is not null then
        continue;
      end if;
      perform pg_advisory_xact_lock(hashtext('app.' || part_name));
      begin
        execute format(
          'create table app.%I partition of app.%I for values from (%L) to (%L)',
          part_name, parent,
          part_start::timestamp at time zone 'UTC',
          (part_start + interval '1 month')::timestamp at time zone 'UTC');
        created := created + 1;
      exception when duplicate_table then
        -- Another caller created it while this one waited for the lock.
        null;
      end;
    end loop;
  end loop;
  return created;
end
$$;

comment on function app.ensure_ingest_log_partitions(date, int) is
  'Creates missing monthly partitions of ingest_batch and ingest_rejection. Idempotent. Returns how many it created.';

revoke execute on function app.ensure_ingest_log_partitions(date, int) from public;
grant execute on function app.ensure_ingest_log_partitions(date, int) to fwcoach_app;

-- Last month, this month and the next two, matching app.event.
select app.ensure_ingest_log_partitions(
  (date_trunc('month', now() at time zone 'UTC') - interval '1 month')::date, 4);

-- migrate:down

drop function app.ensure_ingest_log_partitions(date, int);
-- The append_only triggers and every partition go with the table.
drop table app.ingest_rejection;
