import { setTimeout as sleep } from 'node:timers/promises';

import {
  CollectorRejectReason,
  CredentialState,
  EventType,
  type Harness,
  type HarnessDrift,
  type TelemetryEvent,
  UploadState,
} from '@fwcoach/contracts';

import type { HarnessAdapter, Observation } from './adapters/types.js';
import type { EventBuffer } from './buffer/types.js';
import { collectorEvent } from './collector-events.js';
import type { CollectorConfig } from './config.js';
import type { CursorStore } from './cursors.js';
import type { Logger } from './logger.js';
import { normalize, NormalizeError } from './normalize/normalizer.js';
import { applyPolicy, type KnownCatalog } from './policy/content-level.js';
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
  /** Names the policy may send at L1. Left out, every one is masked (ADR 0015). */
  catalog?: KnownCatalog;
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
   * Batches one flush may send while draining a backlog. Set by a 429 to the
   * batches that got through before it, which is the server's burst, and
   * cleared once nothing sendable is left. Null means BATCHES_PER_FLUSH.
   */
  batchesPerFlush: number | null;
  /**
   * Observations that failed normalization or the content policy, and events
   * in batches ingest refused with a 400 or 422, since the previous heartbeat.
   * Ingest stores nothing for those batches, so this is their only count.
   * Records refused in a partialSuccess are not counted: ingest records them.
   */
  dropped: number;
  /**
   * The single event whose upload was last cut off, and how many times in a
   * row. A reset is only a guess at too large, so it is retried before the
   * event is rejected.
   */
  cutOff: { eventId: string; times: number } | null;
  /** The buffer's eviction count at the previous heartbeat. */
  evictedReported: number;
  /** Per harness, the adapters' cumulative drift counts at the previous heartbeat. */
  driftReported: Map<Harness, HarnessDrift>;
  /** Per key, the current window of logLimited. */
  warnings: Map<string, { start: number; logged: number; suppressed: number }>;
}

export function newDaemonState(): DaemonState {
  return {
    upload: UploadState.Ok,
    lastSuccessAt: null,
    failures: 0,
    retryAt: 0,
    batchesPerFlush: null,
    dropped: 0,
    cutOff: null,
    evictedReported: 0,
    driftReported: new Map(),
    warnings: new Map(),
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
export async function collectOnce(
  deps: DaemonDeps,
  signal: AbortSignal,
  state: DaemonState = newDaemonState(),
): Promise<CollectStats> {
  const stats: CollectStats = { buffered: 0, dropped: 0 };
  let deviceId: string;
  try {
    deviceId = await deps.device.id();
  } catch (error) {
    // Every event carries the device ID. Without one, leave the harness data
    // where it is: the cursors have not moved, so the next pass reads it.
    logLimited(
      deps,
      state,
      'error',
      'device-id',
      { err: error },
      'no device ID yet, collection skipped',
    );
    return stats;
  }
  for (const adapter of deps.adapters) {
    if (signal.aborted) break;
    try {
      const detected = await adapter.detect();
      for (const warning of detected.warnings) {
        logLimited(
          deps,
          state,
          'warn',
          `detect:${adapter.harness}`,
          { harness: adapter.harness },
          warning,
        );
      }
      if (!detected.installed) continue;

      // The session reader and the skill inventory share a harness, so each
      // keeps its own key or one overwrites the other's cursor (#66).
      const cursorKey = adapter.cursorKey ?? `${adapter.harness}:events`;
      const { observations, cursor } = await adapter.collect({
        since: deps.cursors.get(cursorKey),
        signal,
        maxObservations: await readBudget(deps),
      });
      let sendable = 0;
      for (let start = 0; start < observations.length; start += APPEND_CHUNK) {
        const events: TelemetryEvent[] = [];
        for (const obs of observations.slice(start, start + APPEND_CHUNK)) {
          const event = toSendable(deps, state, adapter, deviceId, obs);
          if (event !== null) events.push(event);
        }
        await deps.buffer.append(events);
        sendable += events.length;
      }
      deps.cursors.set(cursorKey, cursor);
      // Counted only once the cursor moves, so a pass that is read again does not count twice.
      stats.dropped += observations.length - sendable;
      stats.buffered += sendable;
    } catch (error) {
      deps.logger.error({ harness: adapter.harness, err: error }, 'collection failed');
    }
  }
  return stats;
}

/**
 * About what one event takes in the buffer. Measured Claude Code events are
 * 600 to 900 bytes, so this errs towards reading less per pass.
 */
const EVENT_BYTES = 1024;

/**
 * How many observations fit in the buffer's free space. What does not fit
 * stays in the harness's files, which keep it, and is read once uploads have
 * made room. Reading it now would evict events nobody has sent yet (#176).
 *
 * At least one append chunk, so a buffer full of events it holds but does not
 * send (a source.ide not in uploadIdes) cannot stop collection for good.
 * Past that, the oldest are evicted and counted as before.
 */
async function readBudget(deps: DaemonDeps): Promise<number> {
  const { bytes } = await deps.buffer.stats();
  const free = Math.floor((deps.config.bufferMaxBytes - bytes) / EVENT_BYTES);
  return Math.max(APPEND_CHUNK, free);
}

function toSendable(
  deps: DaemonDeps,
  state: DaemonState,
  adapter: HarnessAdapter,
  deviceId: string,
  obs: Observation,
): TelemetryEvent | null {
  // Log the type and reason only. Never the observation: it is what we are
  // refusing to send.
  const fields = { harness: adapter.harness, type: obs.type };
  try {
    const result = applyPolicy(
      normalize(obs, {
        harness: adapter.harness,
        harnessVersion: null,
        agentVersion: deps.agentVersion,
        deviceId,
      }),
      deps.config.contentLevel,
      deps.catalog,
    );
    if (result.action === 'send') return result.event;
    logLimited(deps, state, 'warn', `policy:${adapter.harness}`, fields, result.reason);
  } catch (error) {
    // NormalizeError paths are schema locations like data.tool.name, never
    // values, so they are safe to log and say which mapping to fix.
    const paths = error instanceof NormalizeError ? { paths: error.paths } : {};
    logLimited(
      deps,
      state,
      'warn',
      `invalid:${adapter.harness}`,
      { ...fields, ...paths },
      'observation failed validation',
    );
  }
  return null;
}

/** Repeats of one warning or error logged per hour. A broken adapter warns per observation. */
const WARNINGS_PER_HOUR = 10;
const HOUR_MS = 3_600_000;

/**
 * Logs unless its key already logged WARNINGS_PER_HOUR times this hour, so a
 * broken adapter cannot fill the disk. The first line of the next hour carries
 * how many were skipped. Keys are a call site and a harness, never adapter
 * text, so the map stays a handful of entries.
 */
function logLimited(
  deps: DaemonDeps,
  state: DaemonState,
  level: 'warn' | 'error',
  key: string,
  fields: Record<string, unknown>,
  msg: string,
): void {
  const now = clock(deps).getTime();
  let window = state.warnings.get(key);
  let suppressed = 0;
  if (window === undefined || now - window.start >= HOUR_MS) {
    suppressed = window?.suppressed ?? 0;
    window = { start: now, logged: 0, suppressed: 0 };
    state.warnings.set(key, window);
  }
  if (window.logged >= WARNINGS_PER_HOUR) {
    window.suppressed++;
    return;
  }
  window.logged++;
  deps.logger[level](suppressed > 0 ? { ...fields, suppressed } : fields, msg);
}

/**
 * Appends a daemon_heartbeat to the buffer, so it is uploaded like any other
 * event and survives a crash. Counters cover the time since the previous
 * heartbeat, in this process. The ID is the device, the flush interval and a
 * sequence number kept in stateDir, so a heartbeat after a restart in the same
 * interval is not dropped as a duplicate of the one before it. The interval
 * keeps IDs unique when stateDir is wiped and the device ID comes back.
 */
/** The heartbeat's sequence and last upload success, kept with the adapter cursors. */
const HEARTBEAT_KEY = 'fwcoach:heartbeat';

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
  const saved = deps.cursors.get(HEARTBEAT_KEY) ?? {};
  const sequence = Number(saved['sequence'] ?? 0) + 1;
  const savedSuccess = saved['last_success_at'];
  const lastSuccessAt =
    state.lastSuccessAt ?? (typeof savedSuccess === 'string' ? savedSuccess : null);
  const { dropped } = state;
  const drift = driftTotals(deps.adapters);
  await deps.buffer.append([
    collectorEvent({
      type: EventType.DaemonHeartbeat,
      idParts: [deviceId, intervalStart.toISOString(), sequence],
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
        drift: drift.map((now) => sinceReported(now, state.driftReported.get(now.harness))),
        upload: { last_success_at: lastSuccessAt, state: state.upload },
        credential,
      },
    }),
  ]);
  // Saved after the append, like an adapter cursor. A crash between the two
  // reuses the sequence, and ingest keeps the copy already buffered.
  deps.cursors.set(HEARTBEAT_KEY, {
    sequence,
    ...(lastSuccessAt === null ? {} : { last_success_at: lastSuccessAt }),
  });
  state.dropped -= dropped;
  state.evictedReported = stats.evicted;
  state.driftReported = new Map(drift.map((now) => [now.harness, now]));
}

/**
 * Each harness's cumulative drift, summed over its adapters, for those that
 * check their format. Counts only: drift names stay in the log.
 */
function driftTotals(adapters: readonly HarnessAdapter[]): HarnessDrift[] {
  const totals = new Map<Harness, HarnessDrift>();
  for (const adapter of adapters) {
    const counts = adapter.drift?.();
    if (counts === undefined) continue;
    const sum = totals.get(adapter.harness) ?? {
      harness: adapter.harness,
      unknown_record_types: 0,
      unknown_fields: 0,
      unparsable_lines: 0,
    };
    sum.unknown_record_types += counts.unknownRecordTypes;
    sum.unknown_fields += counts.unknownFields;
    sum.unparsable_lines += counts.unparsableLines;
    totals.set(adapter.harness, sum);
  }
  return [...totals.values()];
}

// Adapter counts are cumulative since the process started, and so is the
// state, so a restart starts both from zero.
function sinceReported(now: HarnessDrift, before: HarnessDrift | undefined): HarnessDrift {
  return {
    harness: now.harness,
    unknown_record_types: now.unknown_record_types - (before?.unknown_record_types ?? 0),
    unknown_fields: now.unknown_fields - (before?.unknown_fields ?? 0),
    unparsable_lines: now.unparsable_lines - (before?.unparsable_lines ?? 0),
  };
}

/** Under the mock's 5 MB body limit once base64 and the OTLP envelope are added. */
const BATCH_LIMIT = { maxEvents: 500, maxBytes: 1_000_000 };
const BACKOFF_CAP_MS = 30 * 60_000;
/** Cut-off uploads of one event in a row before it is rejected as too large. */
const CUT_OFF_TRIES = 3;
/**
 * A full 10 MB buffer is about 30 batches, so a backlog after days offline
 * drains over a few flushes instead of in one burst at wake-up. Normal
 * traffic is one batch per flush, well under this.
 */
const BATCHES_PER_FLUSH = 10;

/**
 * Uploads from the buffer until nothing sendable is left, the flush has sent
 * its share of batches, the server pushes back, or the signal aborts. Each
 * outcome decides the batch's fate, so no batch can block the buffer: accepted
 * and partial are acked, a 400 or 422 is acked and counted as dropped, too_large is
 * split, and the rest (every other 4xx, 5xx, network and credential failure)
 * keep the batch and set when to try again, no sooner than any Retry-After.
 * While that time has not come, this returns without uploading.
 *
 * A 429 also lowers the batches per flush to what the server let through, so
 * the rest of a backlog drains at the server's pace without sleeping between
 * batches, which would wake the laptop more often than the flush interval.
 */
export async function flushOnce(
  deps: DaemonDeps,
  signal: AbortSignal,
  state: DaemonState = newDaemonState(),
): Promise<void> {
  if (clock(deps).getTime() < state.retryAt) return;
  let sent = 0;
  while (!signal.aborted && sent < (state.batchesPerFlush ?? BATCHES_PER_FLUSH)) {
    // Events whose source.ide is not in uploadIdes stay buffered, skipped
    // rather than blocking the ones behind them.
    const batch = await deps.buffer.peek({ ...BATCH_LIMIT, ides: deps.config.uploadIdes });
    if (batch.length === 0) {
      state.batchesPerFlush = null;
      return;
    }
    if (!(await deliver(deps, state, batch))) {
      if (state.upload === UploadState.RateLimited) state.batchesPerFlush = Math.max(1, sent);
      return;
    }
    sent++;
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
        // The server's message is left out: it may echo record values.
        deps.logger.warn(
          { rejected: outcome.rejectedCount, of: batch.length },
          'ingest rejected part of a batch',
        );
      }
      return true;
    case 'too_large': {
      const [only] = batch;
      if (batch.length === 1 && only !== undefined) {
        if (!outcome.confirmed) {
          const times = state.cutOff?.eventId === only.event_id ? state.cutOff.times + 1 : 1;
          state.cutOff = { eventId: only.event_id, times };
          if (times < CUT_OFF_TRIES) {
            deps.logger.warn('upload of one large event cut off, backing off');
            backOff(deps, state, UploadState.BackingOff, 0);
            return false;
          }
        }
        state.cutOff = null;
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
      backOff(deps, state, UploadState.BackingOff, outcome.retryAfterMs ?? 0);
      return false;
    case 'unauthorized':
      // The uploader already refreshed the credential once, which rotates and,
      // outside the register cooldown, registers again. Keep the events and
      // keep trying, so a fixed credential on the server side recovers.
      deps.logger.error('ingest refused the device credential, backing off');
      backOff(deps, state, UploadState.Unauthorized, 0);
      return false;
    case 'rejected_request':
      // A refused request is a collector bug, and resending it as-is gets the
      // same answer. The reason is left out: on a 400 it is the server's
      // detail, which may echo record values. Ingest stores nothing for it,
      // so the heartbeat's `dropped` is the only count (#197).
      await deps.buffer.ack(ids);
      state.dropped += batch.length;
      deps.logger.error({ count: batch.length }, 'ingest refused a batch, dropped');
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
 * A Retry-After (on a 429, or on a retryable outcome) is waited first, then
 * the jittered wait.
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
    state.dropped += (await collectOnce(deps, signal, state)).dropped;
    try {
      await emitHeartbeat(deps, signal, state);
    } catch (error) {
      logLimited(deps, state, 'error', 'heartbeat', { err: error }, 'heartbeat failed');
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
