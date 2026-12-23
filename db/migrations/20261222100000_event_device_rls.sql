-- migrate:up

-- Puts app.event and app.device under row-level security, the last two
-- per-engineer tables without it (ADR 0010). Three roles use them, each with
-- its own policy:
--   * fwcoach_app (the API) reads only what app.can_view allows, through
--     app.protect(), and writes neither table.
--   * fwcoach_ingest (the ingest service) inserts events and registers
--     devices. It never reads events back: de-duplication is the msg_id claim
--     in app.ingest_msg, which holds no engineer.
--   * fwcoach_rollup reads every event. Its policy is from BE-3
--     (20261208001000_request_rollup.sql) and stays as it is.

do $$
begin
  if not exists (select from pg_roles where rolname = 'fwcoach_ingest') then
    create role fwcoach_ingest nologin nosuperuser nobypassrls;
  end if;
end
$$;

-- The ingest login is a service like the API's, so it keeps fwcoach_app's
-- grants on the other ingest tables, and gets fwcoach_ingest for these two.
-- Role settings are read from the login only, so it gets the service
-- timeouts from 20261127000100_app_role_timeouts.sql here.
do $$
begin
  if exists (select from pg_roles where rolname = 'fwcoach_ingest_svc') then
    grant fwcoach_app, fwcoach_ingest to fwcoach_ingest_svc;
    alter role fwcoach_ingest_svc set statement_timeout = '30s';
    alter role fwcoach_ingest_svc set lock_timeout = '5s';
    alter role fwcoach_ingest_svc set idle_in_transaction_session_timeout = '60s';
  end if;
end
$$;

-- An event's day is its UTC occurred_at day. A device has no date, so the
-- rule uses today: a manager sees the laptops of whoever reports to them now.
select app.protect('app.event', 'engineer_id', 'occurred_at');
select app.protect('app.device', 'engineer_id');

-- Fleet health counts every device's events, and an event from a laptop no
-- engineer is mapped to yet has no subject for app.can_view. It is nobody's
-- individual data, so platform admins read it as access_log's admins do.
create policy admin_read on app.event for select
  using (app.is_platform_admin(current_setting('app.roles', true)));

revoke insert, update, delete, truncate on app.event, app.device from fwcoach_app;

grant usage on schema app to fwcoach_ingest;
grant insert on app.event to fwcoach_ingest;
-- Only the columns registration and uploads move: ingest never maps a device
-- to an engineer, because that mapping decides whose events these are.
grant select, insert, update (registration_sha256, last_seen_at) on app.device to fwcoach_ingest;
create policy ingest_insert on app.event for insert to fwcoach_ingest with check (true);
-- Registration upserts on registration_sha256 and every upload resolves its
-- credential to a device and moves last_seen_at, so ingest reads and updates
-- every device row.
create policy ingest_select on app.device for select to fwcoach_ingest using (true);
create policy ingest_insert on app.device for insert to fwcoach_ingest with check (true);
create policy ingest_update on app.device for update to fwcoach_ingest
  using (true) with check (true);

-- Policies on a partitioned table apply only to queries through the parent.
-- The baseline's default privileges give fwcoach_app every new table,
-- partitions included, so a direct read of app.event_2026_06 would skip them.
-- Take the partitions away from it, now and in every partition made later.
do $$
declare
  part regclass;
begin
  for part in select inhrelid::regclass from pg_inherits where inhparent = 'app.event'::regclass loop
    execute format('revoke all on table %s from fwcoach_app', part);
  end loop;
end
$$;

create or replace function app.ensure_event_partitions(from_month date, months int default 1)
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
      -- Reads go through app.event, where row-level security applies.
      execute format('revoke all on table app.%I from fwcoach_app', part_name);
      created := created + 1;
    exception when duplicate_table then
      -- Another caller created it while this one waited for the lock.
      null;
    end;
  end loop;
  return created;
end
$$;

-- migrate:down

create or replace function app.ensure_event_partitions(from_month date, months int default 1)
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
    if to_regclass(format('app.%I', part_name)) is not null then
      continue;
    end if;
    perform pg_advisory_xact_lock(hashtext('app.' || part_name));
    begin
      execute format(
        'create table app.%I partition of app.event for values from (%L) to (%L)',
        part_name,
        part_start::timestamp at time zone 'UTC',
        (part_start + interval '1 month')::timestamp at time zone 'UTC');
      created := created + 1;
    exception when duplicate_table then
      null;
    end;
  end loop;
  return created;
end
$$;

do $$
declare
  part regclass;
begin
  for part in select inhrelid::regclass from pg_inherits where inhparent = 'app.event'::regclass loop
    execute format('grant select, insert, update, delete on table %s to fwcoach_app', part);
  end loop;
end
$$;

drop policy ingest_update on app.device;
drop policy ingest_insert on app.device;
drop policy ingest_select on app.device;
drop policy ingest_insert on app.event;
revoke all on app.event, app.device from fwcoach_ingest;
revoke usage on schema app from fwcoach_ingest;

grant insert, update, delete on app.event, app.device to fwcoach_app;

drop policy admin_read on app.event;
drop policy individual_read on app.device;
drop policy individual_read on app.event;
alter table app.device no force row level security;
alter table app.device disable row level security;
-- rollup_worker_select stays: BE-3's migration made it and drops it.
alter table app.event no force row level security;
alter table app.event disable row level security;

do $$
begin
  if exists (select from pg_roles where rolname = 'fwcoach_ingest_svc') then
    alter role fwcoach_ingest_svc reset statement_timeout;
    alter role fwcoach_ingest_svc reset lock_timeout;
    alter role fwcoach_ingest_svc reset idle_in_transaction_session_timeout;
    revoke fwcoach_app, fwcoach_ingest from fwcoach_ingest_svc;
  end if;
end
$$;
-- fwcoach_ingest is cluster-wide and may have login members, so it is left
-- in place, as the baseline leaves fwcoach_app. Creating it again is a no-op.
