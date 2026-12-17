import { z } from 'zod';

import { HarnessSchema } from '../harness.js';
import { Day, Measured, Range } from './common.js';

/**
 * `GET /v1/fleet/health`. Drafted by X-3 (dashboard), served by BE-4 from
 * `ingest_batch`, `ingest_rejection`, `device_credential`, `retention_run`
 * (BE-1) and `daemon_heartbeat` events (AG-1). Admins only.
 *
 * It answers "are collectors reporting, and is anything being dropped", so
 * it counts devices and uploads, never usage per person.
 */
export const RejectionReason = z.enum([
  'invalid_schema',
  'not_base64',
  'not_json',
  'too_large',
  'out_of_window',
]);
export type RejectionReason = z.infer<typeof RejectionReason>;

/** A device as the lists show it. Sorted by owner name, never by a usage number. */
export const FleetDevice = z.strictObject({
  deviceId: z.string(),
  owner: z.strictObject({ id: z.string(), name: z.string() }),
  agentVersion: z.string().nullable(),
  lastSeenAt: z.iso.datetime(),
});
export type FleetDevice = z.infer<typeof FleetDevice>;

export const FleetHealth = z.strictObject({
  range: Range,
  /** Last day with finished batch counts. */
  dataThrough: Day.nullable(),
  devices: z.strictObject({
    /** Devices that have ever uploaded and whose owner has not departed. */
    total: z.number().int().nonnegative(),
    /** Uploaded at least once in the last 24 hours. */
    reportingLastDay: z.number().int().nonnegative(),
    /** No upload for 3 days or more. Listed in `quietDevices`. */
    quiet: z.number().int().nonnegative(),
    /**
     * No upload for more than 24 hours, the quiet ones included. Listed in
     * `silentDevices`. Optional, like the other BE-4 additions below, until
     * the dashboard reads it. The API always sends it.
     */
    silent: z.number().int().nonnegative().optional(),
    /** Devices no engineer is mapped to. Counted above, never listed: a list row needs an owner. */
    unassigned: z.number().int().nonnegative().optional(),
  }),
  /** Collector versions in use, newest first. */
  agentVersions: z.array(
    z.strictObject({ version: z.string(), devices: z.number().int().nonnegative() }),
  ),
  /** One row per day in the range, from `ingest_batch`. */
  uploads: z.array(
    z.strictObject({
      day: Day,
      batches: z.number().int().nonnegative(),
      accepted: z.number().int().nonnegative(),
      duplicates: z.number().int().nonnegative(),
      rejected: z.number().int().nonnegative(),
    }),
  ),
  /** Records not stored, by reason, over the range. Never the payload. */
  rejections: z.array(
    z.strictObject({ reason: RejectionReason, count: z.number().int().nonnegative() }),
  ),
  /** Which harnesses each reporting device sent events for in the range. */
  harnesses: z.array(
    z.strictObject({ harness: HarnessSchema, devices: z.number().int().nonnegative() }),
  ),
  /** Devices with no upload for 3 days or more, sorted by owner name. */
  quietDevices: z.array(FleetDevice),
  /** Devices with no upload for more than 24 hours, sorted by owner name. Includes `quietDevices`. */
  silentDevices: z.array(FleetDevice).optional(),
  /**
   * Events collectors evicted from a full buffer, summed over the heartbeats
   * in the range. Null when no heartbeat arrived, which is not the same as
   * none evicted.
   */
  bufferEvictions: Measured.optional(),
  /** Devices whose newest credential has expired or expires within 7 days. */
  credentialsExpiring: z.number().int().nonnegative().optional(),
  /** The most recent retention job (ADR 0006). Null before the first run. */
  lastRetentionRun: z
    .strictObject({
      ranAt: z.iso.datetime(),
      dryRun: z.boolean(),
      partitionsDropped: z.number().int().nonnegative(),
      rowsPurged: z.number().int().nonnegative(),
    })
    .nullable(),
});
export type FleetHealth = z.infer<typeof FleetHealth>;
