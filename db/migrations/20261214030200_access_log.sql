-- migrate:up

-- Who looked at whom. One row per allowed view of an individual, written in
-- the same transaction as the read (ADR 0010).
create table app.access_log (
  id         bigint generated always as identity primary key,
  -- No foreign keys: the record must outlive a departed engineer's row.
  viewer_id  text not null,
  subject_id text not null,
  -- The route template, like /v1/engineers/{engineerId}. Never the query string.
  route      text not null,
  viewed_at  timestamptz not null default now()
);

create index access_log_viewed_at_idx on app.access_log (viewed_at desc, id desc);
create index access_log_subject_idx on app.access_log (subject_id, viewed_at desc);

comment on table app.access_log is
  'Audit of individual views. Append-only, readable by platform admins only.';

select app.append_only('app.access_log');

alter table app.access_log enable row level security;
alter table app.access_log force row level security;

create policy admin_read on app.access_log for select
  using (app.is_platform_admin(current_setting('app.roles', true)));

-- A caller can only record a view as themselves, so a bug cannot attribute a
-- view to someone else.
create policy caller_insert on app.access_log for insert
  with check (viewer_id = current_setting('app.engineer_id', true));

-- migrate:down

drop table app.access_log;
