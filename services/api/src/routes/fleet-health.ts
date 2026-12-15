import { api, EventType, HarnessSchema } from '@fwcoach/contracts';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';

import { Role } from '../auth/principal.js';
import { withCaller } from '../db.js';
import { problem } from '../problem.js';
import { reportRange, type ReportRange } from './report-scope.js';

const DAY_MS = 86_400_000;
/** With no range in the query: the last seven UTC days, today included. */
const DEFAULT_RANGE_DAYS = 7;
/** A device is silent after this long without an upload, and quiet after the longer one. */
const SILENT_AFTER_HOURS = 24;
const QUIET_AFTER_HOURS = 72;
const CREDENTIAL_WARNING_DAYS = 7;

/**
 * Every device that has uploaded by $1, with its latest upload. `ingest_batch` is
 * the record of an upload, so a device that only enrolled is not in the
 * fleet yet. A device whose owner has left is out. A device no engineer is
 * mapped to stays in, with no owner.
 */
const fleet = `
  fleet as (
    select last.device_id, last.last_seen_at, last.agent_version,
      e.employee_id as owner_id, e.display_name as owner_name
    from (
      select distinct on (device_id) device_id, received_at as last_seen_at, agent_version
      from app.ingest_batch
      where received_at <= $1::timestamptz
      order by device_id, received_at desc
    ) last
    left join app.device d on d.device_id = last.device_id
    left join app.engineer e on e.employee_id = d.engineer_id
    where e.departed_at is null
  )`;

interface DeviceCounts {
  total: number;
  reporting: number;
  silent: number;
  quiet: number;
  unassigned: number;
}
interface DeviceRow {
  device_id: string;
  owner_id: string;
  owner_name: string;
  agent_version: string | null;
  last_seen_at: Date;
  quiet: boolean;
}

function defaultRange(now: Date): ReportRange {
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  const day = (date: Date) => date.toISOString().slice(0, 10);
  return { from: day(new Date(to.getTime() - DEFAULT_RANGE_DAYS * DAY_MS)), to: day(to) };
}

/** Newest first, comparing dotted numbers as numbers so 1.10.0 sorts above 1.9.0. */
export function compareVersionsDescending(a: string, b: string): number {
  return b.localeCompare(a, 'en', { numeric: true });
}

/**
 * Reads the whole fleet health response as of `now`. Counts devices and
 * uploads only, never usage, and lists people by name.
 */
export async function readFleetHealth(
  client: pg.PoolClient,
  range: ReportRange,
  now: Date,
): Promise<api.FleetHealth> {
  const window = [range.from, range.to];
  const between = (column: string) =>
    `${column} >= ($1::date::timestamp at time zone 'UTC')
      and ${column} < ($2::date::timestamp at time zone 'UTC')`;
  const inRange = between('received_at');
  // app.event is partitioned by occurred_at, so filter on that to prune.
  const occurredInRange = between('occurred_at');

  const counts = await client.query<DeviceCounts>(
    `with ${fleet}
     select count(*)::int as total,
       count(*) filter (where last_seen_at > $1::timestamptz - make_interval(hours => $2))::int as reporting,
       count(*) filter (where last_seen_at <= $1::timestamptz - make_interval(hours => $2))::int as silent,
       count(*) filter (where last_seen_at <= $1::timestamptz - make_interval(hours => $3))::int as quiet,
       count(*) filter (where owner_id is null)::int as unassigned
     from fleet`,
    [now, SILENT_AFTER_HOURS, QUIET_AFTER_HOURS],
  );
  // By name, then device, so the order is stable and never a ranking.
  const silent = await client.query<DeviceRow>(
    `with ${fleet}
     select device_id, owner_id, owner_name, agent_version, last_seen_at,
       last_seen_at <= $1::timestamptz - make_interval(hours => $3) as quiet
     from fleet
     where owner_id is not null and last_seen_at <= $1::timestamptz - make_interval(hours => $2)
     order by owner_name, device_id`,
    [now, SILENT_AFTER_HOURS, QUIET_AFTER_HOURS],
  );
  const versions = await client.query<{ version: string; devices: number }>(
    `with ${fleet}
     select agent_version as version, count(*)::int as devices
     from fleet where agent_version is not null group by agent_version`,
    [now],
  );
  const uploads = await client.query<api.FleetHealth['uploads'][number]>(
    `select (received_at at time zone 'UTC')::date::text as day, count(*)::int as batches,
       sum(accepted)::float8 as accepted, sum(duplicates)::float8 as duplicates,
       sum(rejected)::float8 as rejected
     from app.ingest_batch where ${inRange} group by 1 order by 1`,
    window,
  );
  const through = await client.query<{ day: string | null }>(
    `select max((received_at at time zone 'UTC')::date)::text as day
     from app.ingest_batch
     where ${inRange} and received_at < date_trunc('day', $3::timestamptz at time zone 'UTC') at time zone 'UTC'`,
    [...window, now],
  );
  const rejections = await client.query<{ reason: string; count: number }>(
    `select reason, count(*)::int as count from app.ingest_rejection
     where ${inRange} group by reason order by reason`,
    window,
  );
  const harnesses = await client.query<{ harness: string; devices: number }>(
    `select harness, count(distinct device_id)::int as devices from app.event
     where ${occurredInRange} group by harness order by harness`,
    window,
  );
  const evictions = await client.query<{ evicted: string | null }>(
    `select sum((payload #>> '{data,buffer,evicted}')::bigint)::text as evicted from app.event
     where ${occurredInRange} and event_type = $3`,
    [...window, EventType.DaemonHeartbeat],
  );
  const credentials = await client.query<{ expiring: number }>(
    `select count(*)::int as expiring from (
       select max(expires_at) as expires_at from app.device_credential
       where revoked_at is null group by device_id
     ) newest
     where expires_at < $1::timestamptz + make_interval(days => $2)`,
    [now, CREDENTIAL_WARNING_DAYS],
  );
  const retention = await client.query<{
    ran_at: Date;
    dry_run: boolean;
    partitions_dropped: number;
    rows_purged: string;
  }>(
    `select ran_at, dry_run, cardinality(partitions_dropped) as partitions_dropped, rows_purged::text
     from app.retention_run order by ran_at desc, id desc limit 1`,
  );

  const devices = counts.rows[0];
  if (devices === undefined) throw new Error('The fleet count query returned no row.');
  const listed = silent.rows.map((row) => ({
    quiet: row.quiet,
    device: {
      deviceId: row.device_id,
      owner: { id: row.owner_id, name: row.owner_name },
      agentVersion: row.agent_version,
      lastSeenAt: row.last_seen_at.toISOString(),
    },
  }));
  const evicted = evictions.rows[0]?.evicted ?? null;
  const lastRun = retention.rows[0];

  return api.FleetHealth.parse({
    range,
    dataThrough: through.rows[0]?.day ?? null,
    devices: {
      total: devices.total,
      reportingLastDay: devices.reporting,
      quiet: devices.quiet,
      silent: devices.silent,
      unassigned: devices.unassigned,
    },
    agentVersions: versions.rows.sort((a, b) => compareVersionsDescending(a.version, b.version)),
    uploads: uploads.rows,
    rejections: rejections.rows,
    // A collector's own events carry a source that is not a harness. Skip it.
    harnesses: harnesses.rows.filter((row) => HarnessSchema.safeParse(row.harness).success),
    quietDevices: listed.filter((row) => row.quiet).map((row) => row.device),
    silentDevices: listed.map((row) => row.device),
    bufferEvictions: evicted === null ? null : Number(evicted),
    credentialsExpiring: credentials.rows[0]?.expiring ?? 0,
    lastRetentionRun:
      lastRun === undefined
        ? null
        : {
            ranAt: lastRun.ran_at.toISOString(),
            dryRun: lastRun.dry_run,
            partitionsDropped: lastRun.partitions_dropped,
            rowsPurged: Number(lastRun.rows_purged),
          },
  });
}

/**
 * `GET /v1/fleet/health?from=&to=`. Platform admins only: the lists name
 * device owners across the whole company.
 */
export function registerFleetHealth(app: FastifyInstance, pool: pg.Pool) {
  app.get('/fleet/health', async (request, reply) => {
    const caller = request.principal;
    if (!caller.roles.includes(Role.PlatformAdmin)) {
      return problem(reply, 403, 'Fleet health is for platform administrators.');
    }
    const query = request.query as Record<string, unknown>;
    const asOf = new Date();
    const range =
      query['from'] === undefined && query['to'] === undefined
        ? defaultRange(asOf)
        : reportRange(query);
    if (!range) return problem(reply, 400, 'Provide a valid UTC from and to range, or neither.');
    return withCaller(
      pool,
      caller,
      async (client) => {
        // Owners come from the directory tables. Until those are migrated in,
        // say so instead of failing on a missing table.
        const { rows } = await client.query<{ ready: boolean }>(
          "select to_regclass('app.engineer') is not null as ready",
        );
        if (rows[0]?.ready !== true) {
          return problem(reply, 503, 'Directory tables are not installed. Run the migrations.');
        }
        return readFleetHealth(client, range, asOf);
      },
      { snapshot: true },
    );
  });
}
