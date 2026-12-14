-- migrate:up
do $$
begin
  if not exists (select from pg_roles where rolname = 'fwcoach_rollup') then
    create role fwcoach_rollup nologin nosuperuser nobypassrls;
  end if;
end
$$;

grant usage on schema app to fwcoach_rollup;
grant select on app.event to fwcoach_rollup;
create policy rollup_worker_select on app.event for select to fwcoach_rollup using (true);

create table app.request_rollup_daily (
  day date not null,
  engineer_id text not null,
  harness text not null,
  model_id text,
  requests bigint not null,
  requests_with_tokens bigint not null,
  requests_no_data bigint generated always as (requests - requests_with_tokens) stored,
  requests_with_total bigint not null,
  tokens_input numeric,
  tokens_output numeric,
  tokens_cache_read numeric,
  tokens_cache_write numeric,
  tokens_total numeric,
  credits numeric,
  unique nulls not distinct (day, engineer_id, harness, model_id)
);

create table app.rollup_day (day date primary key);

-- HTTP access is enabled separately once BE-2 can apply the caller policy.
revoke all on app.request_rollup_daily, app.rollup_day from fwcoach_app;
grant select, insert, delete on app.request_rollup_daily, app.rollup_day to fwcoach_rollup;
alter table app.request_rollup_daily enable row level security;
alter table app.request_rollup_daily force row level security;
create policy rollup_worker on app.request_rollup_daily
  to fwcoach_rollup using (true) with check (true);

-- migrate:down
drop table app.rollup_day, app.request_rollup_daily;
drop policy if exists rollup_worker_select on app.event;
revoke select on app.event from fwcoach_rollup;
revoke usage on schema app from fwcoach_rollup;
