-- Apply as migration owner after BE-2 provides app.protect and app.reports_to,
-- and after enable-usage-report-reads.sql.
begin;
select app.protect('app.antipattern_finding', 'engineer_id', 'day');
grant select on app.antipattern_finding to fwcoach_app;
commit;
