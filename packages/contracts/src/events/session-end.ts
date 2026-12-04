import { z } from 'zod';

const count = z.number().int().nonnegative();

/**
 * Totals for a closed session. The Cursor and Claude Code hooks fill
 * different keys, and a missing key means not measured, so every measurement
 * is optional. Do not default a missing count to 0 downstream.
 */
export const SessionEndData = z.object({
  session_summary: z.object({
    close_reason: z.string().optional(),
    end_reason: z.string().optional(),
    duration_s: z.number().nonnegative().optional(),
    pdlc_session: z.boolean().optional(),
    phases: count.optional(),
    stages_started: count.optional(),
    stages_completed: count.optional(),
    turns: count.optional(),
  }),
});
export type SessionEndData = z.infer<typeof SessionEndData>;
