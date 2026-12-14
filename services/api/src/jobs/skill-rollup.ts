import { EventType } from '@fwcoach/contracts';
import type pg from 'pg';

const dayFilter = `occurred_at >= ($1::date::timestamp at time zone 'UTC')
  and occurred_at < (($1::date + 1)::timestamp at time zone 'UTC')
  and engineer_id is not null`;
const harness = `coalesce(payload #>> '{ext,fwcoach,harness}', harness)`;
const skillId = `case when coalesce(payload #>> '{data,artifact,plugin}', '') <> ''
  and strpos(payload #>> '{data,artifact,name}', ':') = 0
  then (payload #>> '{data,artifact,plugin}') || ':' || (payload #>> '{data,artifact,name}')
  else payload #>> '{data,artifact,name}' end`;

export async function rebuildSkills(client: pg.PoolClient, day: string): Promise<number> {
  await client.query("select pg_advisory_xact_lock(hashtext('app.skill_install_daily'))");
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
    [day, EventType.InventorySnapshot],
  );
  const affectsLaterDays = Boolean(removed.rowCount || snapshots.rowCount);
  const refreshDays = `select day from app.rollup_day where $2 and day > $1 union select $1::date`;
  await client.query(`delete from app.skill_install_daily where day in (${refreshDays})`, [
    day,
    affectsLaterDays,
  ]);
  await client.query(
    `
    with snapshots as (
      select days.day as effective_day, s.*
      from (${refreshDays}) days join app.skill_inventory_snapshot s on s.day <= days.day
    ), resets as (
      select distinct on (effective_day, engineer_id, device_id, harness, scope)
        effective_day, engineer_id, device_id, harness, scope, observed_at, msg_id
      from snapshots cross join lateral jsonb_array_elements_text(complete_scopes) as scopes(scope)
      order by effective_day, engineer_id, device_id, harness, scope, observed_at desc, msg_id desc
    )
    insert into app.skill_install_daily (day, engineer_id, harness, skill_id)
    select distinct s.effective_day, s.engineer_id, s.harness, skill->>'id'
    from snapshots s cross join lateral jsonb_array_elements(s.skills) skill
    left join resets r on (s.effective_day, s.engineer_id, s.device_id, s.harness, skill->>'scope') =
      (r.effective_day, r.engineer_id, r.device_id, r.harness, r.scope)
    where r.observed_at is null or (s.observed_at, s.msg_id) >= (r.observed_at, r.msg_id)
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
    group by 1, 2, 3 on conflict do nothing
  `,
    [day, EventType.CommandInvoked],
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
    where skill_id <> '' group by engineer_id, harness, skill_id`,
    [day, EventType.CommandInvoked],
  );
  return (snapshots.rowCount ?? 0) + (usage.rowCount ?? 0);
}
