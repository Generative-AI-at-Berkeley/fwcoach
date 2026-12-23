import { EventType, NamePlaceholder } from '@fwcoach/contracts';
import type pg from 'pg';

import { DETAIL_RETENTION_MONTHS } from './retention.js';

const dayFilter = `occurred_at >= ($1::date::timestamp at time zone 'UTC')
  and occurred_at < (($1::date + 1)::timestamp at time zone 'UTC')
  and engineer_id is not null`;
const harness = `coalesce(payload #>> '{ext,fwcoach,harness}', harness)`;
const skillId = `case when coalesce(payload #>> '{data,artifact,plugin}', '') <> ''
  and strpos(payload #>> '{data,artifact,name}', ':') = 0
  then (payload #>> '{data,artifact,plugin}') || ':' || (payload #>> '{data,artifact,name}')
  else payload #>> '{data,artifact,name}' end`;

// The collector sends every skill outside the catalog as `custom`, and every
// name at L0 as `withheld` (ADR 0015). One placeholder stands for many
// different skills, so counting it as a skill would merge them into one that
// does not exist. They are left out of every skill table.
const placeholders = Object.values(NamePlaceholder);

const sourceInventory = `
  select day, engineer_id, device_id, harness, observed_at, msg_id, skills, complete_scopes
  from app.skill_inventory_snapshot
  union all
  select day, engineer_id, device_id, harness, (day::timestamp at time zone 'UTC'),
    '00000000-0000-0000-0000-000000000000'::uuid, skills, '[]'::jsonb
  from app.skill_inventory_baseline`;

const resolvePresence = `resets as (
    select distinct on (effective_day, engineer_id, device_id, harness, scope)
      effective_day, engineer_id, device_id, harness, scope, observed_at, msg_id
    from snapshots cross join lateral jsonb_array_elements_text(complete_scopes) as scopes(scope)
    order by effective_day, engineer_id, device_id, harness, scope, observed_at desc, msg_id desc
  ), present as (
    select s.effective_day, s.engineer_id, s.device_id, s.harness, skill
    from snapshots s cross join lateral jsonb_array_elements(s.skills) skill
    left join resets r on (s.effective_day, s.engineer_id, s.device_id, s.harness, skill->>'scope') =
      (r.effective_day, r.engineer_id, r.device_id, r.harness, r.scope)
    where r.observed_at is null or (s.observed_at, s.msg_id) >= (r.observed_at, r.msg_id)
  )`;

async function compactInventory(client: pg.PoolClient) {
  const { rows } = await client.query<{ cutoff: string; expired: boolean }>(
    `
    with dates as (
      select (date_trunc('month', now() at time zone 'UTC')
        - make_interval(months => $1))::date as cutoff
    )
    select cutoff::text, exists(select from app.skill_inventory_snapshot where day < cutoff) as expired
    from dates`,
    [DETAIL_RETENTION_MONTHS],
  );
  const state = rows[0];
  if (!state?.expired) return;
  // Save positive state across the retention boundary without keeping the
  // old event IDs, observation timestamps or a trail of individual scans.
  await client.query(
    `
    with inventory as (${sourceInventory}), snapshots as (
      select $1::date - 1 as effective_day, s.* from inventory s where s.day < $1
    ), ${resolvePresence},
    devices as (select distinct engineer_id, device_id, harness from snapshots)
    insert into app.skill_inventory_baseline (day, engineer_id, device_id, harness, skills)
    select $1::date - 1, d.engineer_id, d.device_id, d.harness,
      coalesce(jsonb_agg(distinct jsonb_build_object('id', p.skill->>'id', 'scope', p.skill->>'scope'))
        filter (where p.skill is not null), '[]'::jsonb)
    from devices d left join present p using (engineer_id, device_id, harness)
    group by d.engineer_id, d.device_id, d.harness
    on conflict (engineer_id, device_id, harness) do update
      set day = excluded.day, skills = excluded.skills
  `,
    [state.cutoff],
  );
  await client.query("delete from app.skill_inventory_baseline where skills = '[]'::jsonb");
  await client.query(
    `
    insert into app.skill_first_observed as first (engineer_id, harness, skill_id, day)
    select s.engineer_id, s.harness, skill->>'id', min(s.day)
    from app.skill_inventory_snapshot s cross join lateral jsonb_array_elements(s.skills) skill
    where s.day < $1
    group by s.engineer_id, s.harness, skill->>'id'
    on conflict (engineer_id, harness, skill_id) do update
      set day = least(first.day, excluded.day)
  `,
    [state.cutoff],
  );
  await client.query('delete from app.skill_inventory_snapshot where day < $1', [state.cutoff]);
}

export async function rebuildSkills(client: pg.PoolClient, day: string): Promise<number> {
  await client.query("select pg_advisory_xact_lock(hashtext('app.skill_install_daily'))");
  await compactInventory(client);
  await client.query('delete from app.skill_usage_fact where day = $1', [day]);
  const removed = await client.query('delete from app.skill_inventory_snapshot where day = $1', [
    day,
  ]);
  const snapshots = await client.query(
    `
    insert into app.skill_inventory_snapshot
      (day, engineer_id, device_id, harness, observed_at, msg_id, skills, complete_scopes)
    select $1::date, engineer_id, device_id, ${harness}, occurred_at, msg_id,
      coalesce((
        select jsonb_agg(jsonb_build_object('id', skill->>'id', 'name', skill->>'name', 'scope', skill->>'scope'))
        from jsonb_array_elements(payload #> '{ext,fwcoach,skills}') skill
        where skill->>'id' <> '' and skill->>'name' <> ''
          and skill->>'id' <> all($3::text[])
          and skill->>'scope' in ('user', 'workspace', 'plugin')
      ), '[]'::jsonb),
      case when jsonb_typeof(payload #> '{ext,fwcoach,complete_skill_scopes}') = 'array'
        and not exists (
          select from jsonb_array_elements(payload #> '{ext,fwcoach,skills}') skill
          where not coalesce(skill->>'id' <> '' and skill->>'name' <> ''
            and skill->>'scope' in ('user', 'workspace', 'plugin'), false)
        )
        then payload #> '{ext,fwcoach,complete_skill_scopes}' else '[]'::jsonb end
    from app.event
    where ${dayFilter} and event_type = $2
      and jsonb_typeof(payload #> '{ext,fwcoach,skills}') = 'array'`,
    [day, EventType.InventorySnapshot, placeholders],
  );
  const affectsLaterDays = Boolean(removed.rowCount || snapshots.rowCount);
  const refreshDays = `select day from app.rollup_day where $2 and day > $1 union select $1::date`;
  await client.query(`delete from app.skill_install_daily where day in (${refreshDays})`, [
    day,
    affectsLaterDays,
  ]);
  await client.query(
    `
      with inventory as (${sourceInventory}), snapshots as (
      select days.day as effective_day, s.*
        from (${refreshDays}) days join inventory s on s.day <= days.day
      ), ${resolvePresence}
    insert into app.skill_install_daily (day, engineer_id, harness, skill_id)
      select distinct effective_day, engineer_id, harness, skill->>'id' from present
  `,
    [day, affectsLaterDays],
  );
  await client.query(
    `
    insert into app.skill_dim as dim (harness, skill_id, name, last_seen)
    select distinct on (s.harness, skill->>'id')
      s.harness, skill->>'id', skill->>'name', s.observed_at
    from app.skill_inventory_snapshot s cross join lateral jsonb_array_elements(s.skills) skill
    where s.day = $1 and skill->>'id' <> '' and skill->>'name' <> ''
    order by s.harness, skill->>'id', s.observed_at desc, s.msg_id
    on conflict (harness, skill_id) do update
      set name = excluded.name, last_seen = excluded.last_seen
    where excluded.last_seen > dim.last_seen`,
    [day],
  );
  await client.query(
    `
    insert into app.skill_dim (harness, skill_id, name, last_seen)
    select ${harness}, ${skillId}, ${skillId}, max(occurred_at)
    from app.event where ${dayFilter} and event_type = $2
      and payload #>> '{data,artifact,type}' = 'skills'
      and payload #>> '{data,artifact,resolved}' = 'true' and (${skillId}) <> ''
      and (${skillId}) <> all($3::text[])
    group by 1, 2, 3 on conflict do nothing
  `,
    [day, EventType.CommandInvoked, placeholders],
  );
  const usage = await client.query(
    `
    with invocations as (
      select engineer_id, ${harness} as harness, ${skillId} as skill_id
      from app.event
      where ${dayFilter} and event_type = $2 and payload #>> '{data,artifact,resolved}' = 'true'
    )
    insert into app.skill_usage_fact (day, engineer_id, harness, skill_id, invocations)
    select $1::date, engineer_id, harness, skill_id, count(*) from invocations
    where skill_id <> '' and skill_id <> all($3::text[])
    group by engineer_id, harness, skill_id`,
    [day, EventType.CommandInvoked, placeholders],
  );
  return (snapshots.rowCount ?? 0) + (usage.rowCount ?? 0);
}
