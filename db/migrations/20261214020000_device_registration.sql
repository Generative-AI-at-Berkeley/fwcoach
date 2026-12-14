-- migrate:up

-- The SHA-256 of the registration credential Jamf installed on the laptop.
-- Registering again with the same credential (after a credential expired
-- while the laptop slept, or a lost device.json) finds this row and keeps
-- the same device_id, instead of leaving an orphan device that fleet health
-- would flag as silent forever. Agreed with AG-1 on #59. The unique index is
-- the next migration, built concurrently.
--
-- A new nullable column with a check is instant: no row has a value to check.
alter table app.device add column registration_sha256 bytea
  constraint device_registration_sha256_length check (octet_length(registration_sha256) = 32);

-- migrate:down

alter table app.device drop column registration_sha256;
