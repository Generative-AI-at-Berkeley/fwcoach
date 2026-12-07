import { z } from 'zod';

import { EventTypeSchema } from '../event-type.js';

/** Why the collector gave up on an event before sending it. */
export const CollectorRejectReason = {
  /** Over the pipeline's size limit even in a batch of one (HTTP 413). */
  TooLarge: 'too_large',
} as const;
export type CollectorRejectReason =
  (typeof CollectorRejectReason)[keyof typeof CollectorRejectReason];

/**
 * Sent in place of an event the collector could not deliver, so the loss is
 * counted instead of silent. Carries only the rejected event's identity and
 * size, never its content.
 */
export const EventRejectedData = z.strictObject({
  rejected: z.strictObject({
    event_id: z.uuid(),
    event_type: EventTypeSchema,
    /** Size of the rejected event's JSON in bytes. */
    bytes: z.number().int().nonnegative(),
    reason: z.enum([CollectorRejectReason.TooLarge]),
  }),
});
export type EventRejectedData = z.infer<typeof EventRejectedData>;
