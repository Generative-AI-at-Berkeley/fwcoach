-- migrate:up transaction:false

-- Unique, so a registration upserts on it. Nulls are distinct, so a device
-- created another way (tests, a future import) needs none. Concurrently, so
-- uploads, which read app.device, never wait on the build. It must be the
-- only statement in the file: dbmate sends a file as one query, and Postgres
-- runs a multi-statement query as one transaction, where concurrently fails.
-- squawk assumes every migration runs in a transaction (.squawk.toml); this
-- one opts out above.
-- squawk-ignore ban-concurrent-index-creation-in-transaction
create unique index concurrently if not exists device_registration_sha256 on app.device (registration_sha256);

-- migrate:down transaction:false

-- squawk-ignore ban-concurrent-index-creation-in-transaction
drop index concurrently if exists app.device_registration_sha256;
