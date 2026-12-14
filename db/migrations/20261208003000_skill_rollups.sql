-- migrate:up
create table app.skill_dim (
  harness text not null,
  skill_id text not null,
  name text not null,
  last_seen timestamptz not null,
  primary key (harness, skill_id)
);

create table app.skill_inventory_snapshot (
  day date not null,
  engineer_id text not null,
  device_id text not null,
  harness text not null,
  observed_at timestamptz not null,
  msg_id uuid not null,
  skills jsonb not null,
  complete_scopes jsonb not null,
  primary key (day, msg_id)
);
create index skill_snapshot_scope_idx on app.skill_inventory_snapshot
  (engineer_id, device_id, harness, observed_at);

create table app.skill_usage_fact (
  day date not null,
  engineer_id text not null,
  harness text not null,
  skill_id text not null,
  invocations bigint not null,
  primary key (day, engineer_id, harness, skill_id)
);

create table app.skill_install_daily (
  day date not null,
  engineer_id text not null,
  harness text not null,
  skill_id text not null,
  primary key (day, engineer_id, harness, skill_id)
);

revoke all on app.skill_dim, app.skill_inventory_snapshot, app.skill_usage_fact from fwcoach_app;
revoke all on app.skill_install_daily from fwcoach_app;
grant select, insert, update on app.skill_dim to fwcoach_rollup;
grant select, insert, delete on app.skill_inventory_snapshot, app.skill_usage_fact to fwcoach_rollup;
alter table app.skill_inventory_snapshot enable row level security;
alter table app.skill_inventory_snapshot force row level security;
create policy rollup_worker on app.skill_inventory_snapshot
  to fwcoach_rollup using (true) with check (true);
alter table app.skill_usage_fact enable row level security;
alter table app.skill_usage_fact force row level security;
create policy rollup_worker on app.skill_usage_fact
  to fwcoach_rollup using (true) with check (true);
grant select, insert, delete on app.skill_install_daily to fwcoach_rollup;
alter table app.skill_install_daily enable row level security;
alter table app.skill_install_daily force row level security;
create policy rollup_worker on app.skill_install_daily
  to fwcoach_rollup using (true) with check (true);

-- migrate:down
drop table if exists app.skill_install_daily;
drop table app.skill_usage_fact, app.skill_inventory_snapshot, app.skill_dim;
