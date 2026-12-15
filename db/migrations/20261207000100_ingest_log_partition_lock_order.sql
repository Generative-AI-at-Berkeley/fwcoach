-- migrate:up

-- Creating a month of ingest_batch locks ingest_batch and then, through the
-- rejection foreign key, ingest_rejection. An upload writes its rejections
-- before its batch row, so it takes the two in the other order, and the two
-- could deadlock. One of them was rolled back with 40P01. The upload answered
-- 503 and the collector retried, so nothing was lost, but the integration
-- suite hit it often.
--
-- The function now takes both locks itself, rejection first, before it
-- creates anything. It waits for uploads in flight and they wait for it.
-- It still takes no lock when the partitions exist, which is every call but
-- the first of a month. Same body otherwise.
create or replace function app.ensure_ingest_log_partitions(from_month date, months int default 1)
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
      -- Rejection, then batch: the order an upload and the retention job take
      -- them. The create below would take batch first.
      lock table app.ingest_rejection, app.ingest_batch in access exclusive mode;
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

-- migrate:down

create or replace function app.ensure_ingest_log_partitions(from_month date, months int default 1)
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
