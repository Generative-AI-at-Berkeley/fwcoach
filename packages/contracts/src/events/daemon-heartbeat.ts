import { z } from 'zod';

/** What the uploader is doing when the heartbeat is taken. */
export const UploadState = {
  Ok: 'ok',
  BackingOff: 'backing_off',
  RateLimited: 'rate_limited',
  /** A 401 survived one credential refresh. Uploads stop until restart. */
  Unauthorized: 'unauthorized',
} as const;
export type UploadState = (typeof UploadState)[keyof typeof UploadState];

const count = z.number().int().nonnegative();

/**
 * The collector's own health, emitted once per flush interval.
 *
 * Counters (`buffer.evicted`, `dropped`) cover the time since the previous
 * heartbeat, so fleet health sums them and a restart resets nothing.
 * `buffer.events` and `buffer.bytes` are levels at the moment of the
 * heartbeat. Field names follow AG-1 (#10), not the payload document's
 * example, which the PR asks a reviewer to check against.
 */
export const DaemonHeartbeatData = z.strictObject({
  buffer: z.strictObject({
    events: count,
    bytes: count,
    max_bytes: count,
    /** Oldest events evicted for space since the previous heartbeat. */
    evicted: count,
  }),
  /** Observations that failed normalization or the content policy since the previous heartbeat. */
  dropped: count,
  upload: z.strictObject({
    /** Null until the first accepted upload since the collector started. */
    last_success_at: z.iso.datetime({ offset: true }).nullable(),
    state: z.enum([
      UploadState.Ok,
      UploadState.BackingOff,
      UploadState.RateLimited,
      UploadState.Unauthorized,
    ]),
  }),
  credential: z.strictObject({
    /** Read from the credential itself. Null for the local development token, which never expires. */
    expires_at: z.iso.datetime({ offset: true }).nullable(),
  }),
});
export type DaemonHeartbeatData = z.infer<typeof DaemonHeartbeatData>;
