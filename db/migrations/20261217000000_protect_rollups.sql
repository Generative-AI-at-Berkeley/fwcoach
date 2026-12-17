-- migrate:up

-- BE-3's facts and rollups, readable by the API under the BE-2 rule. This
-- replaces db/enable-usage-report-reads.sql and enable-skill-adoption-reads.sql,
-- which BE-3 left to apply by hand. Each
-- per-engineer table gets the individual_read policy from app.protect(), so
-- a caller sees a row only if app.can_view allows them that engineer on that
-- row's day. The rollup worker keeps its own policy from BE-3.
select app.protect('app.request_rollup_daily', 'engineer_id', 'day');
select app.protect('app.session_activity_daily', 'engineer_id', 'day');
select app.protect('app.skill_install_daily', 'engineer_id', 'day');
select app.protect('app.skill_usage_fact', 'engineer_id', 'day');
select app.protect('app.skill_inventory_snapshot', 'engineer_id', 'day');
select app.protect('app.skill_first_observed', 'engineer_id', 'day');

grant select on
  app.request_rollup_daily,
  app.session_activity_daily,
  app.skill_install_daily,
  app.skill_usage_fact,
  app.skill_inventory_snapshot,
  app.skill_first_observed
to fwcoach_app;

-- Not per engineer: which days are built, and skill names.
grant select on app.rollup_day, app.skill_dim to fwcoach_app;

-- migrate:down

revoke select on app.rollup_day, app.skill_dim from fwcoach_app;

revoke select on
  app.request_rollup_daily,
  app.session_activity_daily,
  app.skill_install_daily,
  app.skill_usage_fact,
  app.skill_inventory_snapshot,
  app.skill_first_observed
from fwcoach_app;

-- RLS stays on: BE-3's migrations turned it on and their rollback turns it off.
drop policy individual_read on app.skill_first_observed;
drop policy individual_read on app.skill_inventory_snapshot;
drop policy individual_read on app.skill_usage_fact;
drop policy individual_read on app.skill_install_daily;
drop policy individual_read on app.session_activity_daily;
drop policy individual_read on app.request_rollup_daily;
