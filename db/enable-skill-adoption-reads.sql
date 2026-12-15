-- Apply after the BE-2 access helpers, enable-usage-report-reads.sql and the
-- shared AG-4 inventory and completeness fields can reach Postgres.
begin;
select app.protect('app.skill_inventory_snapshot', 'engineer_id', 'day');
select app.protect('app.skill_usage_fact', 'engineer_id', 'day');
select app.protect('app.skill_install_daily', 'engineer_id', 'day');
select app.protect('app.skill_first_observed', 'engineer_id', 'day');
grant select on app.skill_dim, app.skill_inventory_snapshot, app.skill_usage_fact,
  app.skill_install_daily, app.skill_first_observed to fwcoach_app;
commit;
