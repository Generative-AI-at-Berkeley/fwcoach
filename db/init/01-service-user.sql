-- Runs once, when the compose Postgres volume is first created
-- (docker-entrypoint-initdb.d). Creates the login users services connect as.
-- Local only: the passwords are dev defaults, like the owner's.
-- Their groups come from migrations, which run after this, so the users are
-- created standalone and granted membership there: fwcoach_api by the
-- baseline, fwcoach_ingest_svc by 20261222100000_event_device_rls.sql.
create role fwcoach_api login password 'fwcoach_api' nosuperuser nobypassrls;
-- The ingest service. Only it may write app.event and app.device.
create role fwcoach_ingest_svc login password 'fwcoach_ingest_svc' nosuperuser nobypassrls;
