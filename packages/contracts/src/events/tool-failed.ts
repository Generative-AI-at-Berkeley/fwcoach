import { z } from 'zod';

/**
 * A tool call that failed or was interrupted.
 *
 * The Cursor hook sends `failure_type` and `is_interrupt` on every failure.
 * Claude Code only marks a failed result with `is_error: true` and keeps the
 * reason in error text the collector never reads, so it can only fill these
 * when its transcript records them as fields (docs/formats/claude-code.md).
 * Both are optional for that reason. A missing value means not recorded, so
 * never default it to `false` or "error" downstream.
 */
export const ToolFailedData = z.object({
  tool: z.object({
    name: z.string(),
    failure_type: z.string().optional(),
    is_interrupt: z.boolean().optional(),
    // The Cursor hook reports sub-millisecond timings, so this is not an int.
    duration_ms: z.number().nonnegative().optional(),
  }),
});
export type ToolFailedData = z.infer<typeof ToolFailedData>;
