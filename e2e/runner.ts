/**
 * The e2e runner every ticket's checks start from. See e2e/README.md for the
 * order to call these in. Assumes the compose stack is up, as CI's e2e job
 * brings it up: `docker compose up -d --build --wait`.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  applyPolicy,
  collectOnce,
  CollectorConfig,
  createLogger,
  DiskBuffer,
  dryRun,
  flushOnce,
  HttpUploader,
  JamfCredentialProvider,
  recordSent,
  SentLog,
  type ContentLevel,
  type DaemonDeps,
  type HarnessAdapter,
  type Observation,
  type UploadOutcome,
} from '@fwcoach/collector';
import {
  COLLECTOR_IDE,
  Harness,
  type DeliveryMessage,
  type TelemetryEvent,
} from '@fwcoach/contracts';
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
export async function waitForStack(): Promise<void> {
  const deadline = Date.now() + 60_000;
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
 * `traffic.oversized` is not sent here. replayOversized sends it on its own,
 * so its event_rejected replacement stays out of the day's counts.
 */
export async function replayDay(traffic: DayTraffic): Promise<DeviceUpload[]> {
  const uploads: DeviceUpload[] = [];
  for (const device of traffic.devices) {
    const { outcomes, deviceId } = await replayDevice(device, (deps) =>
      deps.buffer.append(device.events.map((event) => allowed(event, deps.config.contentLevel))),
    );
    uploads.push({ employeeId: device.employeeId, deviceId, outcomes });
  }
  return uploads;
}

/** What the contaminated replay sent. */
export interface ContaminatedUpload {
  deviceId: string;
  /** IDs of the events ingest accepted, after the policy cleaned them. */
  uploaded: string[];
  /** Observations normalize or the policy refused outright. */
  dropped: number;
  outcomes: UploadOutcome[];
}

/** What must never reach ingest. Synthetic: no real prompt or home folder. */
const PROMPT_TEXT = 'Please refactor the billing service and do not tell anyone';
const FILE_PATH = '/Users/synthetic-engineer/src/billing/service.ts';
const UNLISTED_KEY = 'unlisted_note';
/** Every string replayContaminated injects, so a check can look for each verbatim. */
export const INJECTED = [PROMPT_TEXT, FILE_PATH, UNLISTED_KEY] as const;

/**
 * Replays a device's day as adapter observations with prompt text, file paths
 * and keys no allowlist lists injected at every depth, through collectOnce
 * (normalize, then the content policy, then the buffer) and flushOnce, as the
 * daemon runs them. Whatever survives lands in Postgres for the privacy scan.
 * The events get new IDs, so ingest does not drop them as duplicates of the
 * clean replay.
 */
export async function replayContaminated(device: DeviceTraffic): Promise<ContaminatedUpload> {
  const adapter = replayAdapter(device.events.map(contaminated));
  let dropped = 0;
  const { outcomes, uploaded, deviceId } = await replayDevice(device, async (deps) => {
    dropped = (await collectOnce({ ...deps, adapters: [adapter] }, AbortSignal.timeout(60_000)))
      .dropped;
  });
  return { deviceId, uploaded, dropped, outcomes };
}

/** What `fwcoach run --dry-run` and `fwcoach show` gave for one device's replay. */
export interface ShownUpload {
  deviceId: string;
  /** `--dry-run` once the pass had buffered the events, before the flush sent them. */
  dryRun: DeliveryMessage[];
  /** `show` after the flush: the sent log, read as the command reads it. */
  shown: DeliveryMessage[];
  /** IDs of the events ingest accepted. */
  uploaded: string[];
  outcomes: UploadOutcome[];
}

/**
 * Replays a device's day as clean adapter observations, under new event IDs,
 * the way `fwcoach run --once` runs: collectOnce into the DiskBuffer, then
 * flushOnce through recordSent, so accepted batches go to the sent log
 * `fwcoach show` reads. Between the two it takes what `--dry-run` prints.
 */
export async function replayShown(device: DeviceTraffic): Promise<ShownUpload> {
  const adapter = replayAdapter(device.events.map((event) => observed(event, 'shown')));
  let printed: DeliveryMessage[] = [];
  const { outcomes, uploaded, shown, deviceId } = await replayDevice(device, async (deps) => {
    await collectOnce({ ...deps, adapters: [adapter] }, AbortSignal.timeout(60_000));
    // No adapters, so it prints the buffer alone. The adapter here ignores
    // cursors and would repeat every event.
    printed = await dryRun(
      {
        config: deps.config,
        adapters: [],
        logger,
        agentVersion: AGENT_VERSION,
        device: deps.device,
      },
      AbortSignal.timeout(60_000),
    );
  });
  return { deviceId, dryRun: printed, shown, uploaded, outcomes };
}

/** What the collector sent for an event too big to upload. */
export interface OversizedUpload {
  deviceId: string;
  /** The event ingest answered 413 for, even alone. */
  oversizedId: string;
  /** IDs of the events ingest accepted. */
  uploaded: string[];
  outcomes: UploadOutcome[];
}

/**
 * Buffers `traffic.oversized`, an event over ingest's body limit even alone,
 * and flushes it as the daemon does. It goes straight into the buffer: its
 * padding is in `ext`, which the content policy would strip, and the check is
 * what the uploader does with an event that is still too big after policy.
 */
export async function replayOversized(device: DeviceTraffic): Promise<OversizedUpload> {
  const [oversized] = device.events;
  if (oversized === undefined) throw new Error('generateDay returned no oversized event.');
  const { outcomes, uploaded, deviceId } = await replayDevice(device, (deps) =>
    deps.buffer.append([oversized]),
  );
  return { deviceId, oversizedId: oversized.event_id, uploaded, outcomes };
}

/** An adapter that hands over `observations` on every pass. */
function replayAdapter(observations: Observation[]): HarnessAdapter {
  return {
    harness: Harness.ClaudeCode,
    detect: () => Promise.resolve({ installed: true, formats: ['e2e'], warnings: [] }),
    collect: () => Promise.resolve({ cursor: {}, observations }),
  };
}

/**
 * A generated event as the observation an adapter would report. `tag` goes
 * into the source key, so the event gets a new ID and ingest does not drop it
 * as a duplicate of the clean replay.
 */
function observed(event: TelemetryEvent, tag: string): Observation {
  return {
    type: event.event_type,
    occurredAt: event.occurred_at,
    sourceKey: [tag, event.event_id],
    msg: event.msg,
    session: {
      sessionId: event.session.session_id,
      conversationId: event.session.conversation_id,
      promptId: event.session.prompt_id,
      source: event.session.source,
    },
    model: { name: event.model.name, id: event.model.id },
    repoName: event.repo.name,
    data: event.data,
  };
}

function contaminated(event: TelemetryEvent, n: number): Observation {
  const observation = withUnlistedKeys(observed(event, 'contaminated')) as Observation;
  // Every third also carries content in keys the policy knows, which it must
  // drop or replace rather than strip.
  if (n % 3 !== 0) return observation;
  return {
    ...observation,
    msg: PROMPT_TEXT,
    data: { ...observation.data, prompt: PROMPT_TEXT, file_path: FILE_PATH },
  };
}

/** Adds a key no allowlist lists, holding prompt text and a path, to every object. */
function withUnlistedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withUnlistedKeys);
  if (value === null || typeof value !== 'object') return value;
  return {
    ...Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withUnlistedKeys(v)])),
    [UNLISTED_KEY]: { text: PROMPT_TEXT, cwd: FILE_PATH },
  };
}

/**
 * Gives `device` its own DiskBuffer in a temp dir, lets `fill` put events in
 * it, and drains it with flushOnce through HttpUploader and recordSent, as
 * the daemon does. The device registers through the device flow with its
 * token as the Jamf registration credential, so the device ID is the one
 * ingest minted. Returns it and what the sent log then holds. Throws if the
 * buffer does not drain.
 */
async function replayDevice(
  device: DeviceTraffic,
  fill: (deps: DaemonDeps) => Promise<void>,
): Promise<{
  deviceId: string;
  outcomes: UploadOutcome[];
  uploaded: string[];
  shown: DeliveryMessage[];
}> {
  const stateDir = mkdtempSync(join(tmpdir(), 'fwcoach-e2e-'));
  // ingest-mock accepts every harness, so nothing is held back here.
  const collector = CollectorConfig.parse({
    ingestUrl: config.ingestUrl,
    stateDir,
    uploadIdes: [...Object.values(Harness), COLLECTOR_IDE],
  });
  const registrationCredentialPath = join(stateDir, 'registration');
  writeFileSync(registrationCredentialPath, device.token, { mode: 0o600 });
  const jamf = new JamfCredentialProvider({
    baseUrl: collector.ingestUrl,
    registerPath: collector.registerPath,
    rotatePath: collector.rotatePath,
    registrationCredentialPath,
    stateDir,
    logger,
  });
  const buffer = DiskBuffer.open(stateDir, collector.bufferMaxBytes, logger);
  const http = new HttpUploader(collector.ingestUrl, jamf, AGENT_VERSION);
  const outcomes: UploadOutcome[] = [];
  const uploaded: string[] = [];
  const deps: DaemonDeps = {
    config: collector,
    adapters: [],
    buffer,
    uploader: recordSent(
      {
        upload: async (events) => {
          const outcome = await http.upload(events);
          outcomes.push(outcome);
          if (outcome.kind === 'accepted') uploaded.push(...events.map((e) => e.event_id));
          return outcome;
        },
      },
      new SentLog(stateDir),
      logger,
    ),
    logger,
    agentVersion: AGENT_VERSION,
    device: {
      id: () => jamf.deviceId(),
      credentialExpiresAt: async () => (await jamf.current()).expiresAt,
    },
    cursors: new Map(),
  };
  try {
    await fill(deps);
    await flushOnce(deps, AbortSignal.timeout(60_000));
    const deviceId = await jamf.deviceId();
    const left = (await buffer.stats()).events;
    if (left > 0) {
      throw new Error(
        `${String(left)} events of device ${deviceId} are still buffered after the flush, last upload ${outcomes.at(-1)?.kind ?? 'none'}. Check docker compose logs ingest-mock.`,
      );
    }
    // The state dir is new, so everything in the sent log is from this replay.
    return { deviceId, outcomes, uploaded, shown: new SentLog(stateDir).read(new Date(0)) };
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
