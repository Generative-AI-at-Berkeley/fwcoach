import { z } from 'zod';

import { HarnessSchema } from '../harness.js';

/**
 * `source.ide` on the events the collector emits about itself, so nothing that
 * counts devices per harness counts a collector install as one. Proposed, not
 * a value the pipeline accepts yet.
 */
export const COLLECTOR_IDE = 'fwcoach';

/** What the uploader is doing when the heartbeat is taken. */
export const UploadState = {
  Ok: 'ok',
  BackingOff: 'backing_off',
  RateLimited: 'rate_limited',
  /**
   * The latest upload got 401 even after the collector rotated its
   * credential, or registered again when rotation was refused. It keeps
   * retrying on its normal backoff, and this heartbeat waits in the buffer
   * until an upload is accepted.
   */
  Unauthorized: 'unauthorized',
} as const;
export type UploadState = (typeof UploadState)[keyof typeof UploadState];

/** Whether the collector holds a credential to upload with. */
export const CredentialState = {
  /**
   * Not registered yet, or registration is failing. The collector cannot use
   * a credential without an `exp` claim, so that also reports none.
   */
  None: 'none',
  Present: 'present',
} as const;
export type CredentialState = (typeof CredentialState)[keyof typeof CredentialState];

const count = z.number().int().nonnegative();

/**
 * Transcript records one harness's adapter did not recognise since the
 * previous heartbeat (AG-2). Counts only. Which record type or field it was
 * stays in the collector's log.
 */
export const HarnessDrift = z.object({
  harness: HarnessSchema,
  unknown_record_types: count,
  unknown_fields: count,
  unparsable_lines: count,
});
export type HarnessDrift = z.infer<typeof HarnessDrift>;

/**
 * The collector's own health, emitted once per flush interval.
 *
 * Counters (`buffer.evicted`, `dropped`, `drift`) cover the time since the previous
 * heartbeat, so fleet health sums them and a restart resets nothing.
 * `buffer.events` and `buffer.bytes` are levels at the moment of the
 * heartbeat. Field names follow AG-1 (#10), not the payload document's
 * example, which the PR asks a reviewer to check against.
 */
export const DaemonHeartbeatData = z.object({
  buffer: z.object({
    events: count,
    bytes: count,
    max_bytes: count,
    /** Oldest events evicted for space since the previous heartbeat. */
    evicted: count,
  }),
  /**
   * Observations that failed normalization or the content policy, and events
   * in batches ingest refused with a 400 or 422, since the previous heartbeat.
   */
  dropped: count,
  /**
   * One entry per adapter that checks its format, zeros included. Missing on
   * heartbeats from collectors older than this field.
   */
  drift: z.array(HarnessDrift).optional(),
  upload: z.object({
    /** Null until the first accepted upload since the collector started. */
    last_success_at: z.iso.datetime({ offset: true }).nullable(),
    state: z.enum([
      UploadState.Ok,
      UploadState.BackingOff,
      UploadState.RateLimited,
      UploadState.Unauthorized,
    ]),
  }),
  credential: z.discriminatedUnion('state', [
    z.object({ state: z.literal(CredentialState.None), expires_at: z.null() }),
    z.object({
      state: z.literal(CredentialState.Present),
      /** Read from the credential itself. Null only for the local development token, which never expires. */
      expires_at: z.iso.datetime({ offset: true }).nullable(),
    }),
  ]),
});
export type DaemonHeartbeatData = z.infer<typeof DaemonHeartbeatData>;
