/**
 * The e2e runner every ticket's checks start from. See e2e/README.md for the
 * order to call these in. Assumes the compose stack is up, as CI's e2e job
 * brings it up: `docker compose up -d --build --wait`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  applyPolicy,
  CollectorConfig,
  createLogger,
  DiskBuffer,
  flushOnce,
  HttpUploader,
  StaticCredentialProvider,
  type ContentLevel,
  type DaemonDeps,
  type UploadOutcome,
} from '@fwcoach/collector';
import type { TelemetryEvent } from '@fwcoach/contracts';
import {
  generateOrg,
  type DayTraffic,
  type DeviceTraffic,
  type SyntheticPerson,
} from '@fwcoach/testkit';
import pg from 'pg';

import { loadConfig } from './config.js';
import { FIXTURE_ORG } from './fixture-org.js';

const config = loadConfig();
const logger = createLogger('warn');

/** Fixed, so a failing run reproduces. */
export const SEED = 1209;
/** Yesterday in UTC: inside ingest's occurred_at window, and a whole day BE-3 can roll up. */
export const DAY = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
/** What generateDay puts in source.agent_version. */
const AGENT_VERSION = '0.1.0';

/**
 * The org the run uses. generateOrg (BE-2) once it stops throwing "not
 * implemented", AG-1's ten-person fixture until then. Any other error from
 * generateOrg is a bug and is thrown, never covered by the fixture.
 */
export function syntheticOrg(): readonly SyntheticPerson[] {
  try {
    return generateOrg({
      seed: SEED,
      departments: 3,
      levels: 2,
      engineersPerTeam: 3,
      reorgOn: new Date(`${DAY}T00:00:00Z`),
    });
  } catch (error) {
    if (error instanceof Error && error.message.includes('not implemented')) return FIXTURE_ORG;
    throw error;
  }
}

/**
 * Waits until ingest-mock and the API answer /readyz and ingest-mock stores
 * events in Postgres. CI's `--wait` already waits for health, so this mostly
 * turns a stack that is missing or on the memory store into one clear error.
 */
export async function waitForStack(timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let status = '';
  while (Date.now() < deadline) {
    const [ingest, api] = await Promise.all([readyz(config.ingestUrl), readyz(config.apiUrl)]);
    if (ingest?.['store'] === 'postgres' && api !== null) return;
    status = `ingest-mock ${describeReady(ingest)}, api ${describeReady(api)}`;
    await sleep(1000);
  }
  throw new Error(
    `The compose stack is not ready: ${status}. Run docker compose up -d --build --wait, then check docker compose logs.`,
  );
}

async function readyz(baseUrl: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(new URL('/readyz', baseUrl));
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function describeReady(body: Record<string, unknown> | null): string {
  if (body === null) return 'not ready';
  return typeof body['store'] === 'string' ? `ready on the ${body['store']} store` : 'ready';
}

/** What one synthetic device's collector did. */
export interface DeviceUpload {
  employeeId: string;
  deviceId: string;
  /** One per HTTP upload, in order. Every one is `accepted` on a healthy stack. */
  outcomes: UploadOutcome[];
}

/**
 * Uploads a generateDay() day through the collector's own code: each device
 * gets a DiskBuffer in a temp dir, its events pass the content policy at the
 * default level and are appended, and flushOnce drains it through
 * HttpUploader with the device's token, as the daemon does. Throws if the
 * policy drops an event or a device's buffer does not drain.
 *
 * `traffic.oversized` is not sent. It is BE-1's check, and sending it here
 * would put its event_rejected replacement in every ticket's run.
 */
export async function replayDay(traffic: DayTraffic): Promise<DeviceUpload[]> {
  const uploads: DeviceUpload[] = [];
  for (const device of traffic.devices) uploads.push(await replayDevice(device));
  return uploads;
}

async function replayDevice(device: DeviceTraffic): Promise<DeviceUpload> {
  const stateDir = mkdtempSync(join(tmpdir(), 'fwcoach-e2e-'));
  const collector = CollectorConfig.parse({ ingestUrl: config.ingestUrl, stateDir });
  const buffer = DiskBuffer.open(stateDir, collector.bufferMaxBytes, logger);
  const http = new HttpUploader(
    collector.ingestUrl,
    new StaticCredentialProvider(device.token),
    AGENT_VERSION,
  );
  const outcomes: UploadOutcome[] = [];
  const deps: DaemonDeps = {
    config: collector,
    adapters: [],
    buffer,
    uploader: {
      upload: async (events) => {
        const outcome = await http.upload(events);
        outcomes.push(outcome);
        return outcome;
      },
    },
    logger,
    agentVersion: AGENT_VERSION,
    device: {
      id: () => Promise.resolve(device.deviceId),
      credentialExpiresAt: () => Promise.resolve(null),
    },
    cursors: new Map(),
  };
  try {
    await buffer.append(device.events.map((event) => allowed(event, collector.contentLevel)));
    await flushOnce(deps, AbortSignal.timeout(60_000));
    const left = (await buffer.stats()).events;
    if (left > 0) {
      throw new Error(
        `${String(left)} events of device ${device.deviceId} are still buffered after the flush, last upload ${outcomes.at(-1)?.kind ?? 'none'}. Check docker compose logs ingest-mock.`,
      );
    }
    return { employeeId: device.employeeId, deviceId: device.deviceId, outcomes };
  } finally {
    buffer.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
}

/**
 * A generated event the policy drops is a generator or allowlist bug, and
 * would quietly shrink every count a check compares against the traffic.
 */
function allowed(event: TelemetryEvent, level: ContentLevel): TelemetryEvent {
  const result = applyPolicy(event, level);
  if (result.action === 'drop') {
    throw new Error(
      `The content policy dropped generated ${event.event_type} event ${event.event_id}: ${result.reason}. Fix generateDay or the allowlist.`,
    );
  }
  return result.event;
}

let pool: pg.Pool | undefined;

/** Runs a parameterised query against the stack's Postgres as the owner. */
export async function query<R extends pg.QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<R[]> {
  pool ??= new pg.Pool({ connectionString: config.databaseUrl, max: 2 });
  return (await pool.query<R>(sql, params)).rows;
}

/** Call from afterAll, so vitest can exit. */
export async function closeDb(): Promise<void> {
  await pool?.end();
  pool = undefined;
}
