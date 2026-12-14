-- migrate:up

-- The retention job (services/api/src/jobs/retention.ts) runs as the service
-- user, which does not own the partitions it drops. These functions are its
-- only way to drop anything, so the rules live here, not in the caller:
--   * only monthly partitions of app.event, app.ingest_batch and
--     app.ingest_rejection, by their YYYY_MM names. Summary tables are never
--     candidates.
--   * only months that end on or before the cutoff, and the cutoff may be no
--     later than the start of the month 13 months back (ADR 0006). A caller
--     with a wrong clock or a bad argument cannot drop data inside the window.
--   * a batch month only after its rejection month, because of the foreign
--     key (docs/data-model.md).
-- 13 here matches DETAIL_RETENTION_MONTHS in retention.ts. Change both.

create function app.assert_retention_cutoff(cutoff date) returns void
language plpgsql
set search_path = pg_catalog, app
as $$
begin
  if cutoff is null or cutoff <> date_trunc('month', cutoff)::date then
    raise exception 'Retention cutoff must be the first of a month, got %.', cutoff;
  end if;
  -- UTC, like the partition bounds and the job's own cutoff, whatever the
  -- session time zone is.
  if cutoff > (date_trunc('month', now() at time zone 'UTC') - interval '13 months')::date then
    raise exception 'Retention cutoff % is inside the 13-month detail window.', cutoff
      using hint = 'The cutoff is the start of the month 13 months back. Check the clock.';
  end if;
end
$$;

revoke execute on function app.assert_retention_cutoff(date) from public;

-- Partitions the job may drop for this cutoff, with exact row counts, in the
-- order they must go: by month, and within a month the rejection partition
-- before the batch partition it references.
create function app.retention_candidates(cutoff date)
returns table (partition_name text, parent text, month date, row_count bigint)
language plpgsql
security definer
set search_path = pg_catalog, app
as $$
declare
  candidate record;
begin
  perform app.assert_retention_cutoff(cutoff);
  for candidate in
    select part, par, m
    from (
      -- The case keeps to_date away from any other partition's name: SQL
      -- does not promise to check the pattern before evaluating it.
      select c.relname::text as part, p.relname::text as par,
             case when c.relname ~ ('^' || p.relname || '_[0-9]{4}_(0[1-9]|1[0-2])$')
                  then to_date(right(c.relname, 7), 'YYYY_MM') end as m
      from pg_inherits i
      join pg_class c on c.oid = i.inhrelid
      join pg_class p on p.oid = i.inhparent
      where i.inhparent in ('app.event'::regclass, 'app.ingest_batch'::regclass,
                            'app.ingest_rejection'::regclass)
    ) named
    where m is not null and m + interval '1 month' <= cutoff
    order by m, array_position(array['event', 'ingest_rejection', 'ingest_batch'], par)
  loop
    partition_name := candidate.part;
    parent := candidate.par;
    month := candidate.m;
    execute format('select count(*) from app.%I', candidate.part) into row_count;
    return next;
  end loop;
end
$$;

comment on function app.retention_candidates(date) is
  'Detail partitions older than the cutoff, with row counts, in drop order. Read-only. See docs/runbooks/retention.md.';

-- Drops one candidate and returns how many rows it held. lock_timeout so a
-- drop that cannot get its lock fails, and the job can be re-run, instead of
-- queueing in front of every upload.
create function app.drop_retention_partition(partition_name text, cutoff date)
returns bigint
language plpgsql
security definer
set search_path = pg_catalog, app
set lock_timeout = '10s'
as $$
declare
  cand record;
  rows_held bigint;
begin
  select c.parent, c.month, c.row_count into cand
  from app.retention_candidates(cutoff) c
  where c.partition_name = drop_retention_partition.partition_name;
  if not found then
    raise exception '% is not a detail partition older than %.', partition_name, cutoff;
  end if;
  rows_held := cand.row_count;

  if cand.parent in ('ingest_rejection', 'ingest_batch') then
    -- Uploads write ingest_rejection before ingest_batch. Dropping a
    -- rejection month also touches ingest_batch (its foreign key goes), and
    -- detaching a batch month checks ingest_rejection. Taking both locks up
    -- front, in the uploads' order, means the job and an upload can wait on
    -- each other but never deadlock. Brief: the drop takes milliseconds.
    lock table app.ingest_rejection, app.ingest_batch in access exclusive mode;
  end if;
  if cand.parent = 'ingest_batch' then
    if to_regclass(format('app.ingest_rejection_%s', to_char(cand.month, 'YYYY_MM'))) is not null then
      raise exception 'Drop app.ingest_rejection_% before %.', to_char(cand.month, 'YYYY_MM'), partition_name;
    end if;
    -- A partition referenced by a foreign key cannot be dropped while
    -- attached, even when nothing references its rows any more.
    execute format('alter table app.ingest_batch detach partition app.%I', partition_name);
  end if;
  execute format('drop table app.%I', partition_name);
  return rows_held;
end
$$;

comment on function app.drop_retention_partition(text, date) is
  'Drops one detail partition older than the cutoff. Refuses anything else. Returns its row count.';

-- Removes de-duplication claims a month older than the cutoff, or counts them
-- on a dry run. Safe: a claim received before cutoff minus a month belongs
-- to an event dated at most a day after it, so before the cutoff, and a
-- replay of that event is rejected as out_of_window before any claim is
-- looked at.
create function app.prune_ingest_msg(cutoff date, dry_run boolean)
returns bigint
language plpgsql
security definer
set search_path = pg_catalog, app
as $$
declare
  boundary timestamptz;
  pruned bigint;
begin
  perform app.assert_retention_cutoff(cutoff);
  boundary := (cutoff - interval '1 month')::timestamp at time zone 'UTC';
  if dry_run then
    select count(*) into pruned from app.ingest_msg where received_at < boundary;
  else
    delete from app.ingest_msg where received_at < boundary;
    get diagnostics pruned = row_count;
  end if;
  return pruned;
end
$$;

comment on function app.prune_ingest_msg(date, boolean) is
  'Deletes ingest_msg claims older than the cutoff minus a month, or counts them on a dry run.';

revoke execute on function app.retention_candidates(date) from public;
revoke execute on function app.drop_retention_partition(text, date) from public;
revoke execute on function app.prune_ingest_msg(date, boolean) from public;
grant execute on function app.retention_candidates(date) to fwcoach_app;
grant execute on function app.drop_retention_partition(text, date) to fwcoach_app;
grant execute on function app.prune_ingest_msg(date, boolean) to fwcoach_app;

-- migrate:down

drop function app.prune_ingest_msg(date, boolean);
drop function app.drop_retention_partition(text, date);
drop function app.retention_candidates(date);
drop function app.assert_retention_cutoff(date);
