\set ON_ERROR_STOP on
select current_database() = 'fwcoach_rollup_bench' and not exists (
  select from app.event where occurred_at >= (:'day'::date::timestamp at time zone 'UTC')
    and occurred_at < ((:'day'::date + 1)::timestamp at time zone 'UTC')
) as ready \gset
\if :ready
\else
  \echo Use a fresh migrated fwcoach_rollup_bench database and an empty UTC day.
  select 1 / 0;
\endif

select app.ensure_event_partitions(:'day'::date);
insert into app.event (
  msg_id, occurred_at, device_id, engineer_id, harness, event_type, session_id, payload
)
select gen_random_uuid(), (:'day'::date::timestamp at time zone 'UTC') + (i % 86400) * interval '1 second',
  'synthetic-device-' || ((i / 10) % 100), 'synthetic-engineer-' || ((i / 10) % 100),
  'cursor', 'token_usage', 'session-' || (i / 10),
  jsonb_build_object(
    'model', jsonb_build_object('resolved', 'synthetic-model-' || (i % 4)),
    'data', jsonb_build_object('generation', jsonb_build_object('id', 'generation-' || i),
      'tokens', case when i % 11 = 0 then '{}'::jsonb
        else jsonb_build_object('input', i % 101, 'output', i % 31, 'total', (i % 101) + (i % 31)) end)
  )
from generate_series(1, 1000000) as input(i);
analyze app.event;
