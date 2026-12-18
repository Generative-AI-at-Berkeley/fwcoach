import { api, EventType, Harness } from '@fwcoach/contracts';
import type pg from 'pg';

import { priceRollupDay } from '../pricing/reprice.js';
import { evaluatePractice } from './practice-rollup.js';
import { DETAIL_RETENTION_MONTHS } from './retention.js';
import { rebuildSkills } from './skill-rollup.js';

const retainedFrom = `date_trunc('month', now() at time zone 'UTC')
  - make_interval(months => $2)`;
const insertSessions = `
  with observed as (
    select engineer_id, coalesce(payload #>> '{ext,fwcoach,harness}', harness) as harness,
      coalesce(payload #>> '{ext,fwcoach,parent_session_id}', session_id) as session_id,
      coalesce(payload #>> '{ext,fwcoach,is_subagent}', 'false') = 'true'
        or payload #>> '{ext,fwcoach,subagent_id}' is not null as is_child,
      payload #>> '{ext,fwcoach,subagent_id}' as child_id,
      coalesce(payload #>> '{ext,fwcoach,orphan}', 'false') = 'true' as orphan,
      occurred_at, event_type
    from app.event
    where occurred_at >= ($1::date::timestamp at time zone 'UTC')
      and occurred_at < (($1::date + 1)::timestamp at time zone 'UTC')
      and engineer_id is not null
  )
  insert into app.session_activity_daily (
    day, engineer_id, harness, session_id, first_seen, last_seen, started_at, is_orphan
  )
  select $1::date, engineer_id, harness, coalesce(session_id, child_id),
    min(occurred_at), max(occurred_at),
    min(occurred_at) filter (where event_type = $2 and not is_child),
    bool_and(orphan or (session_id is null and is_child))
  from observed
  where session_id is not null or child_id is not null
  group by engineer_id, harness, coalesce(session_id, child_id)`;

const insertUsage = `
  with events as (
    select engineer_id, coalesce(payload #>> '{ext,fwcoach,harness}', harness) as harness,
      coalesce(payload #>> '{model,resolved}', payload #>> '{model,id}',
        payload #>> '{model,name}') as model_id,
      coalesce(session_id, device_id) as session_scope,
      payload #>> '{ext,fwcoach,subagent_id}' as child,
      payload #>> '{data,generation,id}' as generation,
      payload #> '{data,tokens}' as tokens,
      (payload #>> '{ext,fwcoach,credits,amount}')::numeric as credits,
      coalesce(payload #>> '{ext,fwcoach,credits,source}', '') =
        'kiro:messages.jsonl#creditSplit.auxiliary' as auxiliary,
      occurred_at
    from app.event
    where occurred_at >= ($1::date::timestamp at time zone 'UTC')
      and occurred_at < (($1::date + 1)::timestamp at time zone 'UTC')
      and event_type = $2 and engineer_id is not null
  ), measurements as (
    -- The newest value of each field wins. Keying max() on the event time
    -- needs no sort, so a day is one scan and one hash aggregate.
    select *, extract(epoch from occurred_at) as at_epoch,
      to_char(occurred_at at time zone 'UTC', 'YYYYMMDDHH24MISSUS') as at_key,
      (tokens->>'input')::numeric as input, (tokens->>'output')::numeric as output,
      (tokens->>'cache_read')::numeric as cache_read, (tokens->>'cache_write')::numeric as cache_write,
      (tokens->>'total')::numeric as total
    from events
  ), generations as (
    select engineer_id, harness, session_scope, auxiliary, child,
      (max(array[at_key, model_id]) filter (where model_id is not null))[2] as model_id,
      (max(array[at_epoch, input]) filter (where input is not null))[2] as input,
      (max(array[at_epoch, output]) filter (where output is not null))[2] as output,
      (max(array[at_epoch, cache_read]) filter (where cache_read is not null))[2] as cache_read,
      (max(array[at_epoch, cache_write]) filter (where cache_write is not null))[2] as cache_write,
      (max(array[at_epoch, total]) filter (where total is not null))[2] as total,
      (max(array[at_epoch, credits]) filter (where credits is not null))[2] as credits
    from measurements
    group by engineer_id, harness, session_scope, child, generation, auxiliary
  ), classified as (
    select *, harness <> $3 and
      bool_or(child is not null) over (partition by engineer_id, harness, session_scope) as total_ambiguous
    from generations
  )
  insert into app.request_rollup_daily (
    day, engineer_id, harness, model_id, requests, requests_with_tokens,
    requests_with_total, tokens_input, tokens_output, tokens_cache_read, tokens_cache_write,
    tokens_total, credits, tokens_subagent
  )
  select $1::date, engineer_id, harness, model_id,
    count(*) filter (where not auxiliary),
    count(*) filter (
      where not auxiliary and coalesce(input, output, cache_read, cache_write, total) is not null
    ),
    count(total) filter (where not auxiliary and not total_ambiguous),
    sum(input), sum(output), sum(cache_read), sum(cache_write),
    sum(total) filter (where not total_ambiguous), sum(credits),
    sum(total) filter (where child is not null and not total_ambiguous)
  from classified
  group by engineer_id, harness, model_id`;

/** Rebuilds a UTC day under the dedicated rollup database role. */
export async function rollupDay(pool: pg.Pool, day: string): Promise<number> {
  api.Day.parse(day);
  const client = await pool.connect();
  try {
    await client.query('begin');
    // A day's events are grouped per generation. The default work_mem sends
    // that to disk, which is most of the run time at a million events.
    await client.query("set local work_mem = '256MB'");
    const { rows } = await client.query<{ expired: boolean; unfinished: boolean }>(
      `select $1::date < ${retainedFrom} as expired,
        $1::date >= (now() at time zone 'UTC')::date as unfinished`,
      [day, DETAIL_RETENTION_MONTHS],
    );
    if (rows[0]?.unfinished) throw new Error('Rollup day must be a completed UTC day.');
    if (rows[0]?.expired) throw new Error('Rollup day is outside the raw event retention window.');
    await client.query(
      `delete from app.session_activity_daily
        where day < date_trunc('month', now() at time zone 'UTC') - make_interval(months => $1)`,
      [DETAIL_RETENTION_MONTHS],
    );
    // Locking the day also covers concurrent attempts to rebuild an empty day.
    await client.query(
      "select pg_advisory_xact_lock(hashtext('app.rollup_day'), $1::date - date '2000-01-01')",
      [day],
    );
    // Delete the marker before reading events. A concurrent ingest can
    // commit a replacement marker, including when this day was clean.
    await client.query('delete from app.rollup_dirty_day where day = $1', [day]);
    await client.query('delete from app.request_rollup_daily where day = $1', [day]);
    await client.query('delete from app.session_activity_daily where day = $1', [day]);
    const result = await client.query(insertUsage, [day, EventType.TokenUsage, Harness.ClaudeCode]);
    // Same transaction: nobody reads the day's rows before they carry a cost.
    await priceRollupDay(client, day);
    const sessions = await client.query(insertSessions, [day, EventType.SessionStart]);
    const skills = await rebuildSkills(client, day);
    // After the sessions: the orphan rule reads session_activity_daily.
    const findings = await evaluatePractice(client, day);
    await client.query(
      `insert into app.harness_dim
       select harness from app.request_rollup_daily where day = $1
       union select harness from app.session_activity_daily where day = $1
       order by harness
       on conflict do nothing`,
      [day],
    );
    await client.query(
      `insert into app.model_dim (harness, model_id)
       select distinct harness, model_id from app.request_rollup_daily
       where day = $1 and model_id is not null order by harness, model_id
       on conflict do nothing`,
      [day],
    );
    await client.query('insert into app.rollup_day (day) values ($1) on conflict do nothing', [
      day,
    ]);
    await client.query('commit');
    return (result.rowCount ?? 0) + (sessions.rowCount ?? 0) + skills + findings;
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}

export async function rollupDirtyDays(pool: pg.Pool): Promise<number> {
  await pool.query(
    `delete from app.rollup_dirty_day
     where day < date_trunc('month', now() at time zone 'UTC') - make_interval(months => $1)`,
    [DETAIL_RETENTION_MONTHS],
  );
  const { rows } = await pool.query<{ day: string }>(
    `select day::text as day from app.rollup_dirty_day
     where day >= date_trunc('month', now() at time zone 'UTC') - make_interval(months => $1)
       and day < (now() at time zone 'UTC')::date
     order by day`,
    [DETAIL_RETENTION_MONTHS],
  );
  let written = 0;
  for (const { day } of rows) written += await rollupDay(pool, day);
  return written;
}
