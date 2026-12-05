-- migrate:up

-- Rotating upload credentials. Only a SHA-256 of each credential is stored,
-- never the value. SHA-256 without a salt is enough here because credentials
-- are long random tokens the server generates, not passwords a person picks,
-- so there is no dictionary to attack. It also keeps the lookup on every
-- upload to one index probe.
create table app.device_credential (
  credential_sha256 bytea primary key,
  device_id text not null references app.device (device_id) on delete cascade,
  issued_at timestamptz not null default now(),
  expires_at timestamptz not null,
  -- Set to revoke early (lost laptop). Never cleared again.
  revoked_at timestamptz,
  constraint device_credential_sha256_length check (octet_length(credential_sha256) = 32),
  constraint device_credential_expires_after_issue check (expires_at > issued_at)
);

comment on table app.device_credential is
  'Hashes of rotating device credentials. Two rows overlap during rotation. See docs/runbooks/device-credential.md.';

-- Rotation and the runbook's revoke and inspect queries look up a device's
-- credentials, newest first. The upload path uses the primary key instead.
create index device_credential_device_issued on app.device_credential (device_id, issued_at desc);

-- migrate:down

drop table app.device_credential;
