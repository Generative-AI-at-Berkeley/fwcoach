import { HarnessSchema, type api } from '@fwcoach/contracts';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';

import type { Principal } from '../auth/principal.js';
import { withCaller } from '../db.js';
import { findPerson } from '../directory/people.js';
import { DETAIL_RETENTION_MONTHS } from '../jobs/retention.js';
import {
  costTotal,
  mergeCostLines,
  readCostLines,
  readUnpricedRequests,
} from '../pricing/cost-totals.js';
import { problem, ProblemDetail } from '../problem.js';
import {
  CursorResult,
  encodeCursor,
  ExplainQuery,
  parseCursor,
  parseRange,
  type DayRange,
} from './query.js';
import { dataThrough } from './report-scope.js';

const PAGE_SIZE = 100;
/** `event.harness` is free text so ingest never fails on a new one. The contract only names these. */
const KNOWN_HARNESSES = HarnessSchema.options;

/** The sort key of the last event on a page: `occurred_at` as Postgres printed it, then `msg_id`. */
const EventCursor = z.tuple([
  z.string().regex(/^\d{4}-\d{2}-\d{2} [\d:.]+[+-]\d{2}(:\d{2})?$/),
  z.uuid(),
]);
type EventCursor = z.infer<typeof EventCursor>;

/**
 * `GET /v1/me/data`: what fwcoach holds about the caller (spec 7.3). Their
 * devices, their totals per harness, and the event rows behind those totals,
 * as metadata. Payload values never leave the database here, only the names
 * of the fields that were stored.
 *
 * Every query filters on the caller's own ID. There is no engineer parameter,
 * so there is nobody else to ask about.
 */
export function registerMyData(app: FastifyInstance, pool: pg.Pool): void {
  app.get('/me/data', async (request, reply) => {
    const range = parseRange(request.query);
    if (range === null) return problem(reply, 400, ProblemDetail.DateRange);
    const cursor = parseCursor(request.query, EventCursor);
    if (cursor === CursorResult.Invalid) return problem(reply, 400, ProblemDetail.Cursor);
    const after = cursor === CursorResult.Absent ? null : cursor;
    const query = ExplainQuery.safeParse(request.query);
    if (!query.success) return problem(reply, 400, ProblemDetail.Explain);

    const { principal } = request;
    const data = await withCaller(pool, principal, (client) =>
      myData(client, principal, range, after, query.data.explain),
    );
    if (data === null) {
      return problem(reply, 404, ProblemDetail.NotInDirectory);
    }
    return data;
  });
}

async function myData(
  client: pg.PoolClient,
  { engineerId, roles }: Principal,
  range: DayRange,
  after: EventCursor | null,
  explain: boolean,
): Promise<api.MyData | null> {
  const engineer = await findPerson(client, engineerId);
  if (engineer === null) return null;

  const scope = [engineerId, range.from, range.to, KNOWN_HARNESSES];
  const inRange = `engineer_id = $1
    and occurred_at >= $2::date::timestamp at time zone 'UTC'
    and occurred_at < $3::date::timestamp at time zone 'UTC'
    and harness = any($4::text[])`;

  const devices = await client.query<api.MyData['devices'][number]>(
    `select d.device_id as "deviceId",
            (select b.agent_version from app.ingest_batch b
              where b.device_id = d.device_id
              order by b.received_at desc limit 1) as "agentVersion",
            to_char(d.first_seen_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "firstSeenAt",
            to_char(d.last_seen_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "lastSeenAt"
       from app.device d
      where d.engineer_id = $1
      order by d.device_id`,
    [engineerId],
  );

  const harnesses = await client.query<{
    harness: api.MyData['harnesses'][number]['harness'];
    active_days: number;
    sessions: number;
  }>(
    `select harness,
            count(distinct (occurred_at at time zone 'UTC')::date)::int as active_days,
            count(distinct session_id)::int as sessions
       from app.event
      where ${inRange}
      group by harness
      order by harness`,
    scope,
  );

  // The same rollup rows managers see summed, read under row-level security.
  // A sum over rows that all lack a value stays null: not measured, not zero.
  const rollups = await client.query<{
    harness: string;
    tokens: number | null;
    credits: number | null;
    cost_usd: string | null;
    requests: number;
    priced_requests: number;
  }>(
    `select harness,
            sum(tokens_total)::float8 as tokens,
            sum(credits)::float8 as credits,
            sum(cost_usd)::text as cost_usd,
            sum(requests)::float8 as requests,
            sum(requests * coalesce(cost_coverage, 0))::float8 as priced_requests
       from app.request_rollup_daily
      where engineer_id = $1 and day >= $2::date and day < $3::date
        and harness = any($4::text[])
      group by harness`,
    scope,
  );
  const totals = new Map(rollups.rows.map((row) => [row.harness, row]));
  // The same rows as the totals above, as the cost helpers read them.
  const member = `select distinct day, engineer_id from app.request_rollup_daily
    where engineer_id = $1 and day >= $2::date and day < $3::date`;
  const memberParams = [engineerId, range.from, range.to];
  const unpriced = await readUnpricedRequests(client, member, memberParams);
  const lines = explain ? await readCostLines(client, member, memberParams) : undefined;

  const total = await client.query<{ n: number }>(
    `select count(*)::int as n from app.event where ${inRange}`,
    scope,
  );

  // One row past the page tells us whether there is a next page.
  const events = await client.query<api.MyEvent & { key_at: string; key_id: string }>(
    `select to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "occurredAt",
            harness,
            event_type as "eventType",
            session_id as "sessionId",
            array(select jsonb_object_keys(payload) order by 1) as fields,
            occurred_at::text as key_at,
            msg_id::text as key_id
       from app.event
      where ${inRange}
        and ($5::timestamptz is null or (occurred_at, msg_id) < ($5::timestamptz, $6::uuid))
      order by occurred_at desc, msg_id desc
      limit $7`,
    [...scope, after?.[0] ?? null, after?.[1] ?? null, PAGE_SIZE + 1],
  );
  const page = events.rows.slice(0, PAGE_SIZE);
  const last = page.at(-1);

  return {
    engineer,
    roles,
    range,
    dataThrough: await dataThrough(client, range),
    devices: devices.rows,
    harnesses: harnesses.rows.map((row) => {
      const rollup = totals.get(row.harness);
      return {
        harness: row.harness,
        activeDays: row.active_days,
        sessions: row.sessions,
        tokens: rollup?.tokens ?? null,
        credits: rollup?.credits ?? null,
        cost: costTotal(
          rollup === undefined
            ? []
            : [
                {
                  costUsd: rollup.cost_usd,
                  requests: rollup.requests,
                  pricedRequests: rollup.priced_requests,
                },
              ],
          unpriced.filter((slice) => slice.harness === row.harness),
          lines && mergeCostLines(lines.filter((line) => line.harness === row.harness)),
        ),
      };
    }),
    events: page.map(({ key_at: _at, key_id: _id, ...event }) => event),
    totalEvents: total.rows[0]?.n ?? 0,
    nextCursor:
      events.rows.length > PAGE_SIZE && last !== undefined
        ? encodeCursor([last.key_at, last.key_id])
        : null,
    retentionMonths: DETAIL_RETENTION_MONTHS,
  };
}
