-- migrate:up

-- Raw v2 events, partitioned by month on occurred_at so retention is a
-- partition drop (ADR 0006). A row goes in only after its msg_id is claimed in
-- app.ingest_msg in the same transaction.
create table app.event (
  msg_id uuid not null,
  occurred_at timestamptz not null,
  received_at timestamptz not null default now(),
  -- From the verified device credential, never from the payload (BE-1 design).
  device_id text not null,
  -- Null until the device flow maps credentials to engineers (BE-1) and the
  -- engineer table exists (BE-2). The foreign key is added then.
  engineer_id text,
  -- Plain text, not an enum: the pipeline may send new values before we add
  -- them, and an insert must not fail on that. BE-3 joins to harness_dim.
  harness text not null,
  event_type text not null,
  session_id text,
  -- The app.ingest_batch row of the upload this arrived in. No foreign key:
  -- the batch row is written last in the same transaction, once its counts
  -- are known, and batches and event partitions are pruned on their own
  -- schedules.
  batch_id uuid,
  payload jsonb not null,
  primary key (msg_id, occurred_at)
) partition by range (occurred_at);

comment on table app.event is
  'Raw v2 events, one monthly partition each, kept 13 months. See docs/data-model.md.';

-- BE-3 rebuilds one UTC day at a time. Partition pruning picks the month and
-- this narrows to the day inside it.
create index event_occurred_at on app.event (occurred_at);
-- BE-2's /v1/me/data and row-level security filter by engineer and date.
create index event_engineer_occurred_at on app.event (engineer_id, occurred_at);

-- Creates the monthly partitions covering [from_month, from_month + months).
-- Idempotent. Runs as the owner (security definer) because the service user
-- does not own app.event and cannot create its partitions. It takes only a
-- date and an int, and builds names from them with format(), so callers
-- cannot inject SQL.
create function app.ensure_event_partitions(from_month date, months int default 1)
returns int
language plpgsql
security definer
set search_path = pg_catalog, app
as $$
declare
  start_month date := date_trunc('month', from_month)::date;
  part_start date;
  part_name text;
  created int := 0;
begin
  if months < 1 or months > 24 then
    raise exception 'months must be between 1 and 24, got %.', months
      using hint = 'Create partitions a few months at a time.';
  end if;
  for i in 0 .. months - 1 loop
    part_start := (start_month + make_interval(months => i))::date;
    part_name := format('event_%s', to_char(part_start, 'YYYY_MM'));
    -- Double-checked: the common path (the partition exists) takes no lock,
    -- so normal uploads never wait on each other. When it looks missing,
    -- take a lock so two uploads creating the same month queue instead of
    -- both creating it, which would fail the loser's whole ingest
    -- transaction. The lock is held until the caller's transaction ends.
    if to_regclass(format('app.%I', part_name)) is not null then
      continue;
    end if;
    perform pg_advisory_xact_lock(hashtext('app.' || part_name));
    -- The second check is the create itself. A to_regclass here can still
    -- report the partition missing after another caller committed it, because
    -- this function cached the catalog before waiting on the lock. The
    -- exception block only runs on this rare path.
    begin
      -- Partition bounds are in UTC so a month boundary means the same
      -- instant whatever the session time zone is.
      execute format(
        'create table app.%I partition of app.event for values from (%L) to (%L)',
        part_name,
        part_start::timestamp at time zone 'UTC',
        (part_start + interval '1 month')::timestamp at time zone 'UTC');
      created := created + 1;
    exception when duplicate_table then
      -- Another caller created it while this one waited for the lock.
      null;
    end;
  end loop;
  return created;
end
$$;

comment on function app.ensure_event_partitions(date, int) is
  'Creates missing monthly app.event partitions. Idempotent. Returns how many it created.';

revoke execute on function app.ensure_event_partitions(date, int) from public;
grant execute on function app.ensure_event_partitions(date, int) to fwcoach_app;

-- Last month (late events from laptops that were offline), this month and the
-- next two, so ingestion does not wait on DDL in the common case. Older and
-- later months are created on demand by the ingest store and ahead of time by
-- a scheduled job.
select app.ensure_event_partitions(
  (date_trunc('month', now() at time zone 'UTC') - interval '1 month')::date, 4);

-- migrate:down

drop function app.ensure_event_partitions(date, int);
-- Dropping the parent drops every partition with it.
drop table app.event;
