-- Apply as migration owner after BE-2 provides app.protect and app.reports_to.
-- The job's worker policy remains separate from the HTTP caller policies.
begin;
select app.protect('app.request_rollup_daily', 'engineer_id', 'day');
select app.protect('app.session_activity_daily', 'engineer_id', 'day');
grant select on app.rollup_day, app.request_rollup_daily, app.session_activity_daily to fwcoach_app;
commit;
