import { setTimeout as sleep } from 'node:timers/promises';

import {
  CollectorRejectReason,
  CredentialState,
  EventType,
  type TelemetryEvent,
  UploadState,
} from '@fwcoach/contracts';

import type { HarnessAdapter, Observation } from './adapters/types.js';
import type { EventBuffer } from './buffer/types.js';
import { collectorEvent } from './collector-events.js';
import type { CollectorConfig } from './config.js';
import type { CursorStore } from './cursors.js';
import type { Logger } from './logger.js';
import { normalize } from './normalize/normalizer.js';
import { applyPolicy } from './policy/content-level.js';
import type { Uploader, UploadOutcome } from './upload/uploader.js';

export interface DaemonDeps {
  config: CollectorConfig;
  adapters: HarnessAdapter[];
  buffer: EventBuffer;
  uploader: Uploader;
  logger: Logger;
  agentVersion: string;
  device: DeviceIdentity;
  cursors: CursorStore;
  /** Injected in tests. Defaults to the system clock. */
  now?: () => Date;
  /** Jitter source, injected in tests. Defaults to Math.random. */
  random?: () => number;
}

/**
 * Who this device is to the pipeline. Asked at use time, never fixed at
 * startup, because registering again can change the answer.
 */
export interface DeviceIdentity {
  id(): Promise<string>;
  /**
   * Rejects when the device holds no credential (not registered, or no dev
   * token). Null when it has one with no expiry, like the dev token.
   */
  credentialExpiresAt(): Promise<Date | null>;
}

/** What the daemon carries from one pass to the next. One per process. */
export interface DaemonState {
  upload: UploadState;
  /** Last accepted upload since the collector started. */
  lastSuccessAt: string | null;
  /** Consecutive uploads the server pushed back on. Sets the backoff window. */
  failures: number;
  /** No upload before this time, in ms since the epoch. */
  retryAt: number;
  /**
   * Observations that failed normalization or the content policy since the
   * previous heartbeat. Records ingest refuses are not counted here: ingest
   * records them itself, and the collector logs them.
   */
  dropped: number;
  /** The buffer's eviction count at the previous heartbeat. */
  evictedReported: number;
}

export function newDaemonState(): DaemonState {
  return {
    upload: UploadState.Ok,
    lastSuccessAt: null,
    failures: 0,
    retryAt: 0,
    dropped: 0,
    evictedReported: 0,
  };
}

export interface CollectStats {
  buffered: number;
  /** Observations that failed normalization or the policy check. */
  dropped: number;
}

/**
 * Events normalized and buffered at a time. A busy harness hands over thousands
 * of observations in one pass, and holding all of their events at once adds
 * about 5 MB to the collector's peak memory (issue #10).
 */
const APPEND_CHUNK = 500;

/**
 * One collection pass: every adapter, then normalize, then policy, then buffer.
 *
 * Failures are contained at two levels. An adapter that throws is skipped for
 * this pass, so one broken harness does not stop the others. A single bad
 * observation is dropped and counted, so one malformed record cannot stop its
 * harness from reporting forever.
 *
 * Each adapter reads from its saved cursor, and the new cursor is saved only
 * after the pass's events are durably in the buffer. A crash or failure in
 * between re-reads the same records next time, which is safe because their
 * event IDs do not change.
 */
export async function collectOnce(deps: DaemonDeps, signal: AbortSignal): Promise<CollectStats> {
  const stats: CollectStats = { buffered: 0, dropped: 0 };
  let deviceId: string;
  try {
    deviceId = await deps.device.id();
  } catch (error) {
    // Every event carries the device ID. Without one, leave the harness data
    // where it is: the cursors have not moved, so the next pass reads it.
    deps.logger.error({ err: error }, 'no device ID yet, collection skipped');
    return stats;
  }
  for (const adapter of deps.adapters) {
    if (signal.aborted) break;
    try {
      const detected = await adapter.detect();
      for (const warning of detected.warnings) {
        deps.logger.warn({ harness: adapter.harness }, warning);
      }
      if (!detected.installed) continue;

      const { observations, cursor } = await adapter.collect({
        since: deps.cursors.get(adapter.harness),
        signal,
      });
      let sendable = 0;
      for (let start = 0; start < observations.length; start += APPEND_CHUNK) {
        const events: TelemetryEvent[] = [];
        for (const obs of observations.slice(start, start + APPEND_CHUNK)) {
          const event = toSendable(deps, adapter, deviceId, obs);
          if (event !== null) events.push(event);
        }
        await deps.buffer.append(events);
        sendable += events.length;
      }
      deps.cursors.set(adapter.harness, cursor);
      // Counted only once the cursor moves, so a pass that is read again does not count twice.
      stats.dropped += observations.length - sendable;
      stats.buffered += sendable;
    } catch (error) {
      deps.logger.error({ harness: adapter.harness, err: error }, 'collection failed');
    }
  }
  return stats;
}

function toSendable(
  deps: DaemonDeps,
  adapter: HarnessAdapter,
  deviceId: string,
  obs: Observation,
): TelemetryEvent | null {
  // Log the type and reason only. Never the observation: it is what we are
  // refusing to send.
  try {
    const result = applyPolicy(
      normalize(obs, {
        harness: adapter.harness,
        harnessVersion: null,
        agentVersion: deps.agentVersion,
        deviceId,
      }),
      deps.config.contentLevel,
    );
    if (result.action === 'send') return result.event;
    deps.logger.warn({ harness: adapter.harness, type: obs.type }, result.reason);
  } catch {
    deps.logger.warn({ harness: adapter.harness, type: obs.type }, 'observation failed validation');
  }
  return null;
}

/**
 * Appends a daemon_heartbeat to the buffer, so it is uploaded like any other
 * event and survives a crash. Counters cover the time since the previous
 * heartbeat. The ID is the device and the flush interval the heartbeat falls
 * in, so a copy rebuilt after a restart in the same interval is dropped as a
 * duplicate instead of counting twice.
 */
export async function emitHeartbeat(
  deps: DaemonDeps,
  signal: AbortSignal,
  state: DaemonState,
): Promise<void> {
  // Finding the device ID may wait on registration, which a stop cannot interrupt.
  if (signal.aborted) return;
  const deviceId = await deps.device.id();
  const now = clock(deps);
  const stats = await deps.buffer.stats();
  // The heartbeat matters most when the credential is failing, so a missing
  // credential is reported rather than stopping it.
  const credential = await deps.device.credentialExpiresAt().then(
    (expiresAt) => ({
      state: CredentialState.Present,
      expires_at: expiresAt?.toISOString() ?? null,
    }),
    () => ({ state: CredentialState.None, expires_at: null }),
  );
  const intervalMs = deps.config.flushIntervalSeconds * 1000;
  const intervalStart = new Date(Math.floor(now.getTime() / intervalMs) * intervalMs);
  const { dropped } = state;
  await deps.buffer.append([
    collectorEvent({
      type: EventType.DaemonHeartbeat,
      idParts: [deviceId, intervalStart.toISOString()],
      msg: 'collector heartbeat',
      occurredAt: now,
      deviceId,
      agentVersion: deps.agentVersion,
      data: {
        buffer: {
          events: stats.events,
          bytes: stats.bytes,
          max_bytes: deps.config.bufferMaxBytes,
          evicted: stats.evicted - state.evictedReported,
        },
        dropped,
        upload: { last_success_at: state.lastSuccessAt, state: state.upload },
        credential,
      },
    }),
  ]);
  state.dropped -= dropped;
  state.evictedReported = stats.evicted;
}

/** Under the mock's 5 MB body limit once base64 and the OTLP envelope are added. */
const BATCH_LIMIT = { maxEvents: 500, maxBytes: 1_000_000 };
const BACKOFF_CAP_MS = 30 * 60_000;

/**
 * Uploads from the buffer until it is empty, the server pushes back, or the
 * signal aborts. Each outcome decides the batch's fate (docs/contracts/ingest.md,
 * "Behaviour both sides implement"), so no batch can block the buffer:
 * accepted and partial are acked, a refused request is acked and counted,
 * too_large is split, and the rest keep the batch and set when to try again.
 * While that time has not come, this returns without uploading.
 */
export async function flushOnce(
  deps: DaemonDeps,
  signal: AbortSignal,
  state: DaemonState = newDaemonState(),
): Promise<void> {
  if (clock(deps).getTime() < state.retryAt) return;
  while (!signal.aborted) {
    const batch = await deps.buffer.peek(BATCH_LIMIT);
    if (batch.length === 0) return;
    if (!(await deliver(deps, state, batch))) return;
  }
}

/** Uploads one batch. False when the server pushed back and the flush should stop. */
async function deliver(
  deps: DaemonDeps,
  state: DaemonState,
  batch: readonly TelemetryEvent[],
): Promise<boolean> {
  const outcome = await deps.uploader.upload(batch).catch((error: unknown): UploadOutcome => {
    deps.logger.warn({ err: error }, 'upload failed before reaching ingest');
    return { kind: 'retryable', reason: 'upload failed' };
  });
  const ids = batch.map((e) => e.event_id);
  switch (outcome.kind) {
    case 'accepted':
    case 'partial':
      await deps.buffer.ack(ids);
      state.upload = UploadState.Ok;
      state.failures = 0;
      state.lastSuccessAt = clock(deps).toISOString();
      if (outcome.kind === 'partial') {
        // OTLP does not say which records, and resending gets the same answer.
        // Ingest records the refusals itself, so they stay out of `dropped`.
        deps.logger.warn(
          { rejected: outcome.rejectedCount, of: batch.length, detail: outcome.errorMessage },
          'ingest rejected part of a batch',
        );
      }
      return true;
    case 'too_large': {
      const [only] = batch;
      if (batch.length === 1 && only !== undefined) {
        await reject(deps, only);
        return true;
      }
      const half = Math.ceil(batch.length / 2);
      return (
        (await deliver(deps, state, batch.slice(0, half))) &&
        (await deliver(deps, state, batch.slice(half)))
      );
    }
    case 'rate_limited':
      backOff(deps, state, UploadState.RateLimited, outcome.retryAfterMs);
      return false;
    case 'retryable':
      deps.logger.warn({ reason: outcome.reason }, 'upload failed, backing off');
      backOff(deps, state, UploadState.BackingOff, 0);
      return false;
    case 'unauthorized':
      // Refresh and re-registration were already tried. Keep the events and
      // keep trying, so a fixed credential on the server side recovers.
      deps.logger.error('ingest refused the device credential, backing off');
      backOff(deps, state, UploadState.Unauthorized, 0);
      return false;
    case 'rejected_request':
    default:
      // A refused request is a collector bug, and resending it as-is gets the
      // same answer. Any outcome this daemon does not know is treated the
      // same way, because keeping it could block the buffer forever.
      await deps.buffer.ack(ids);
      deps.logger.error(
        { count: batch.length, outcome: outcome.kind, reason: outcome.reason },
        'ingest refused a batch, dropped',
      );
      return true;
  }
}

/**
 * Replaces an event that is too large even alone with event_rejected, so the
 * loss is counted upstream. The replacement is appended before the original is
 * acked, and its ID comes from the original's, so a crash in between repeats
 * the same replacement instead of losing it.
 */
async function reject(deps: DaemonDeps, event: TelemetryEvent): Promise<void> {
  const bytes = Buffer.byteLength(JSON.stringify(event));
  // The collector's own events are small. One that is still too large means
  // the limit is wrong, and replacing it would loop, so it is only logged.
  if (
    event.event_type !== EventType.EventRejected &&
    event.event_type !== EventType.DaemonHeartbeat
  ) {
    await deps.buffer.append([
      collectorEvent({
        type: EventType.EventRejected,
        idParts: [event.event_id],
        msg: 'event rejected',
        occurredAt: clock(deps),
        deviceId: event.device.device_id,
        agentVersion: deps.agentVersion,
        data: {
          rejected: {
            event_id: event.event_id,
            event_type: event.event_type,
            bytes,
            reason: CollectorRejectReason.TooLarge,
          },
        },
      }),
    ]);
  }
  await deps.buffer.ack([event.event_id]);
  deps.logger.warn({ type: event.event_type, bytes }, 'event too large for ingest, rejected');
}

/**
 * Exponential backoff with full jitter: a random wait up to a window that
 * starts at one flush interval and doubles per failure, capped at 30 minutes.
 * A rate limit waits its Retry-After first, then the jittered wait.
 */
function backOff(deps: DaemonDeps, state: DaemonState, upload: UploadState, atLeastMs: number) {
  state.failures++;
  const window = Math.min(
    BACKOFF_CAP_MS,
    deps.config.flushIntervalSeconds * 1000 * 2 ** (state.failures - 1),
  );
  state.upload = upload;
  state.retryAt = clock(deps).getTime() + atLeastMs + random(deps) * window;
}

const clock = (deps: DaemonDeps) => deps.now?.() ?? new Date();
const random = (deps: DaemonDeps) => deps.random?.() ?? Math.random();

/**
 * The long-running loop launchd starts. Collects, emits a heartbeat and
 * flushes every flushIntervalSeconds until the signal aborts (SIGTERM on
 * shutdown).
 */
export async function runDaemon(deps: DaemonDeps, signal: AbortSignal): Promise<void> {
  const intervalMs = deps.config.flushIntervalSeconds * 1000;
  const state = newDaemonState();
  while (!signal.aborted) {
    state.dropped += (await collectOnce(deps, signal)).dropped;
    try {
      await emitHeartbeat(deps, signal, state);
    } catch (error) {
      deps.logger.error({ err: error }, 'heartbeat failed');
    }
    try {
      await flushOnce(deps, signal, state);
    } catch (error) {
      deps.logger.error({ err: error }, 'flush failed, events stay buffered');
    }
    // Return the pass's garbage to the OS before sleeping, which keeps RSS
    // between passes about 8 MB lower (issue #10). V8's memory reducer would do
    // this, but it also wakes the process every 5 s, so the launch agent turns
    // it off and passes --expose-gc instead.
    globalThis.gc?.({ type: 'major', execution: 'sync', flavor: 'last-resort' });
    try {
      // Rejects immediately if the signal is already aborted, so a SIGTERM
      // during a pass never waits out the interval.
      await sleep(intervalMs, undefined, { signal });
    } catch {
      break;
    }
  }
}
