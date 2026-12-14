-- migrate:up
create table app.session_activity_daily (
  day date not null,
  engineer_id text not null,
  harness text not null,
  session_id text not null,
  first_seen timestamptz not null,
  last_seen timestamptz not null,
  started_at timestamptz,
  is_orphan boolean not null,
  primary key (day, engineer_id, harness, session_id)
);

create view app.session_fact with (security_invoker = true) as
select engineer_id, harness, session_id, min(first_seen) as first_seen,
  max(last_seen) as last_seen, min(started_at) as started_at, bool_and(is_orphan) as is_orphan
from app.session_activity_daily
group by engineer_id, harness, session_id;

create table app.rollup_dirty_day (day date primary key);

revoke all on app.session_activity_daily, app.session_fact, app.rollup_dirty_day from fwcoach_app;
grant select, insert, delete on app.session_activity_daily, app.rollup_dirty_day to fwcoach_rollup;
grant select on app.session_fact to fwcoach_rollup;
alter table app.session_activity_daily enable row level security;
alter table app.session_activity_daily force row level security;
create policy rollup_worker on app.session_activity_daily
  to fwcoach_rollup using (true) with check (true);

alter table app.request_rollup_daily add column tokens_subagent numeric;

create function app.mark_rollup_dirty() returns trigger
language plpgsql security definer set search_path = pg_catalog, app as $$
begin
  insert into app.rollup_dirty_day(day)
  select distinct (occurred_at at time zone 'UTC')::date
  from accepted_events
  order by 1
  on conflict (day) do update set day = excluded.day;
  return null;
end
$$;
revoke execute on function app.mark_rollup_dirty() from public;

-- The transition table contains only accepted rows, including for a replay.
create trigger rollup_dirty after insert on app.event
referencing new table as accepted_events
for each statement execute function app.mark_rollup_dirty();

-- migrate:down
drop trigger rollup_dirty on app.event;
drop function app.mark_rollup_dirty();
alter table app.request_rollup_daily drop column tokens_subagent;
drop table app.rollup_dirty_day;
drop view app.session_fact;
drop table app.session_activity_daily;
