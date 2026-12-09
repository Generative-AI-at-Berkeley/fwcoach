-- migrate:up
create table app.skill_inventory_baseline (
  day date not null,
  engineer_id text not null,
  device_id text not null,
  harness text not null,
  skills jsonb not null,
  primary key (engineer_id, device_id, harness)
);
revoke all on app.skill_inventory_baseline from fwcoach_app;
grant select, insert, update, delete on app.skill_inventory_baseline to fwcoach_rollup;
alter table app.skill_inventory_baseline enable row level security;
alter table app.skill_inventory_baseline force row level security;
create policy rollup_worker on app.skill_inventory_baseline
  to fwcoach_rollup using (true) with check (true);

create table app.skill_first_observed (
  engineer_id text not null,
  harness text not null,
  skill_id text not null,
  day date not null,
  primary key (engineer_id, harness, skill_id)
);
revoke all on app.skill_first_observed from fwcoach_app;
grant select, insert, update, delete on app.skill_first_observed to fwcoach_rollup;
alter table app.skill_first_observed enable row level security;
alter table app.skill_first_observed force row level security;
create policy rollup_worker on app.skill_first_observed
  to fwcoach_rollup using (true) with check (true);

-- migrate:down
-- Restore positive state so the preceding worker can rebuild from its
-- snapshot relation. Older detail has already expired.
alter table app.skill_inventory_baseline no force row level security;
alter table app.skill_inventory_snapshot no force row level security;
insert into app.skill_inventory_snapshot (
  day, engineer_id, device_id, harness, observed_at, msg_id, skills, complete_scopes
)
select day, engineer_id, device_id, harness, day::timestamp at time zone 'UTC',
  gen_random_uuid(), skills, '[]'::jsonb
from app.skill_inventory_baseline;
alter table app.skill_inventory_snapshot force row level security;
drop table if exists app.skill_first_observed, app.skill_inventory_baseline;
