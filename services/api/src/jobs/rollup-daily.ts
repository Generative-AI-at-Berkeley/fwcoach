import { api, EventType } from '@fwcoach/contracts';
import type pg from 'pg';

import { DETAIL_RETENTION_MONTHS } from './retention.js';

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
      occurred_at, msg_id
    from app.event
    where occurred_at >= ($1::date::timestamp at time zone 'UTC')
      and occurred_at < (($1::date + 1)::timestamp at time zone 'UTC')
      and event_type = $2 and engineer_id is not null
  ), measurements as (
    select *, (tokens->>'input')::numeric as input, (tokens->>'output')::numeric as output,
      (tokens->>'cache_read')::numeric as cache_read, (tokens->>'cache_write')::numeric as cache_write,
      (tokens->>'total')::numeric as total
    from events
  ), generations as (
    select engineer_id, harness, auxiliary,
      (array_agg(model_id order by occurred_at desc, msg_id) filter (where model_id is not null))[1] as model_id,
      (array_agg(input order by occurred_at desc, msg_id) filter (where input is not null))[1] as input,
      (array_agg(output order by occurred_at desc, msg_id) filter (where output is not null))[1] as output,
      (array_agg(cache_read order by occurred_at desc, msg_id) filter (where cache_read is not null))[1] as cache_read,
      (array_agg(cache_write order by occurred_at desc, msg_id) filter (where cache_write is not null))[1] as cache_write,
      (array_agg(total order by occurred_at desc, msg_id) filter (where total is not null))[1] as total,
      (array_agg(credits order by occurred_at desc, msg_id) filter (where credits is not null))[1] as credits
    from measurements
    group by engineer_id, harness, session_scope, child, generation, auxiliary
  )
  insert into app.request_rollup_daily (
    day, engineer_id, harness, model_id, requests, requests_with_tokens,
    requests_with_total, tokens_input, tokens_output, tokens_cache_read, tokens_cache_write,
    tokens_total, credits
  )
  select $1::date, engineer_id, harness, model_id,
    count(*) filter (where not auxiliary),
    count(*) filter (
      where not auxiliary and coalesce(input, output, cache_read, cache_write, total) is not null
    ),
    count(total) filter (where not auxiliary),
    sum(input), sum(output), sum(cache_read), sum(cache_write), sum(total), sum(credits)
  from generations
  group by engineer_id, harness, model_id`;

/** Rebuilds a UTC day under the dedicated rollup database role. */
export async function rollupDay(pool: pg.Pool, day: string): Promise<number> {
  api.Day.parse(day);
  const client = await pool.connect();
  try {
    await client.query('begin');
    const { rows } = await client.query<{ expired: boolean; unfinished: boolean }>(
      `select $1::date < date_trunc('month', now() at time zone 'UTC')
          - make_interval(months => $2) as expired,
        $1::date >= (now() at time zone 'UTC')::date as unfinished`,
      [day, DETAIL_RETENTION_MONTHS],
    );
    if (rows[0]?.unfinished) throw new Error('Rollup day must be a completed UTC day.');
    if (rows[0]?.expired) throw new Error('Rollup day is outside the raw event retention window.');
    // Locking the day also covers concurrent attempts to rebuild an empty day.
    await client.query(
      "select pg_advisory_xact_lock(hashtext('app.rollup_day'), $1::date - date '2000-01-01')",
      [day],
    );
    await client.query('delete from app.request_rollup_daily where day = $1', [day]);
    const result = await client.query(insertUsage, [day, EventType.TokenUsage]);
    await client.query('insert into app.rollup_day (day) values ($1) on conflict do nothing', [
      day,
    ]);
    await client.query('commit');
    return result.rowCount ?? 0;
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}
