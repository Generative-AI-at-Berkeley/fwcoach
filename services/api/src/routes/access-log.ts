import type { api } from '@fwcoach/contracts';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';

import { Role } from '../auth/principal.js';
import { withCaller } from '../db.js';
import { problem } from '../problem.js';
import {
  CURSOR_PROBLEM,
  CursorResult,
  encodeCursor,
  parseCursor,
  parseRange,
  RANGE_PROBLEM,
  type DayRange,
} from './query.js';

const PAGE_SIZE = 100;

const Query = z.looseObject({ subject: z.string().min(1).max(200).optional() });
/** The `id` of the last entry on a page. IDs rise with time, so they page newest first. */
const LogCursor = z.string().regex(/^\d{1,18}$/);

/**
 * `GET /v1/admin/access-log?from&to&subject&cursor`: who viewed whom, newest
 * first. Platform admins only, here and again in the table's row-level
 * security policy. Reading the log is not itself logged: it shows views of
 * individuals, and this is not one.
 */
export function registerAccessLog(app: FastifyInstance, pool: pg.Pool): void {
  app.get('/admin/access-log', async (request, reply) => {
    const { principal } = request;
    if (!principal.roles.includes(Role.PlatformAdmin)) {
      return problem(reply, 403, 'The access log is for platform admins only.');
    }
    const range = parseRange(request.query);
    if (range === null) return problem(reply, 400, RANGE_PROBLEM);
    const query = Query.safeParse(request.query);
    if (!query.success) return problem(reply, 400, 'Invalid subject. Send one engineer ID.');
    const cursor = parseCursor(request.query, LogCursor);
    if (cursor === CursorResult.Invalid) return problem(reply, 400, CURSOR_PROBLEM);

    const before = cursor === CursorResult.Absent ? null : cursor;
    return withCaller(pool, principal, (client) =>
      accessLog(client, range, query.data.subject ?? null, before),
    );
  });
}

interface Row {
  id: string;
  viewed_at: string;
  viewer_id: string;
  viewer_name: string | null;
  subject_id: string;
  subject_name: string | null;
  route: string;
}

async function accessLog(
  client: pg.PoolClient,
  range: DayRange,
  subject: string | null,
  before: string | null,
): Promise<api.AccessLog> {
  const scope = [range.from, range.to, subject];
  const inScope = `l.viewed_at >= $1::date::timestamp at time zone 'UTC'
    and l.viewed_at < $2::date::timestamp at time zone 'UTC'
    and ($3::text is null or l.subject_id = $3)`;

  const total = await client.query<{ n: number }>(
    `select count(*)::int as n from app.access_log l where ${inScope}`,
    scope,
  );
  // One row past the page tells us whether there is a next page.
  const { rows } = await client.query<Row>(
    `select l.id::text,
            to_char(l.viewed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as viewed_at,
            l.viewer_id, v.display_name as viewer_name,
            l.subject_id, s.display_name as subject_name,
            l.route
       from app.access_log l
       left join app.engineer v on v.employee_id = l.viewer_id
       left join app.engineer s on s.employee_id = l.subject_id
      where ${inScope} and ($4::bigint is null or l.id < $4::bigint)
      order by l.id desc
      limit $5`,
    [...scope, before, PAGE_SIZE + 1],
  );
  const page = rows.slice(0, PAGE_SIZE);
  const last = page.at(-1);

  return {
    range,
    entries: page.map((row) => ({
      viewedAt: row.viewed_at,
      // The log has no foreign keys, so a row can outlive the person. Their ID stands in.
      viewer: { id: row.viewer_id, name: row.viewer_name ?? row.viewer_id },
      subject: { id: row.subject_id, name: row.subject_name ?? row.subject_id },
      route: row.route,
    })),
    total: total.rows[0]?.n ?? 0,
    nextCursor: rows.length > PAGE_SIZE && last !== undefined ? encodeCursor(last.id) : null,
  };
}
