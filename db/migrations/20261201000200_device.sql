-- migrate:up

-- One row per enrolled laptop. The device flow creates it at registration
-- and the ingest path resolves every upload to a device, then to an engineer.
-- The engineer always comes from here, never from the payload, so a payload
-- cannot claim to be someone else.
create table app.device (
  -- Issued by the pipeline at registration. Text, because the payload
  -- document's examples use opaque IDs like dev_01JEXAMPLE7Q, not UUIDs.
  device_id text primary key,
  -- Null until directory data maps the device to an engineer. The foreign key
  -- to app.engineer is added by BE-2.
  engineer_id text,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  constraint device_seen_in_order check (last_seen_at >= first_seen_at)
);

comment on table app.device is
  'Enrolled laptops. The only source of engineer_id for ingested events. See docs/data-model.md.';

-- Fleet health (BE-4) lists devices by engineer and finds silent ones.
create index device_engineer on app.device (engineer_id);
create index device_last_seen_at on app.device (last_seen_at);

-- migrate:down

drop table app.device;
