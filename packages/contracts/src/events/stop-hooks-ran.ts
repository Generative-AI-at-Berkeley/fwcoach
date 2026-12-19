import { z } from 'zod';

const count = z.number().int().nonnegative();

/** Most per-hook durations one event carries. */
export const MAX_HOOK_DURATIONS = 64;

/**
 * PROPOSED (AG-4). The stop hooks that ran when a turn ended. Counts and
 * timings only: hook commands, output and error text are never read. A key
 * the harness did not record is left out, never 0.
 */
export const StopHooksRanData = z.object({
  hooks: z.object({
    count: count.optional(),
    /** One per hook that recorded a duration, in the order they ran. */
    durations_ms: z.array(z.number().nonnegative()).max(MAX_HOOK_DURATIONS).optional(),
    /** Hooks that reported an error. */
    error_count: count.optional(),
    /** A hook stopped the turn from continuing. */
    prevented_continuation: z.boolean().optional(),
  }),
});
export type StopHooksRanData = z.infer<typeof StopHooksRanData>;
