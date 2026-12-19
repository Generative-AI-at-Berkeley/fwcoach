import { z } from 'zod';

// The harness's own kind names, for example `loop`. Never the schedule or prompt.
const kind = z.string().max(128);

/**
 * PROPOSED (AG-4). A scheduled task fired. Kinds and a count only: the cron
 * expression, the task ID and the prompt are never read. A key the harness
 * did not record is left out, never 0.
 */
export const ScheduledTaskFiredData = z.object({
  scheduled_task: z.object({
    cron_kind: kind.optional(),
    task_kind: kind.optional(),
    /** Consecutive firings before this one that did nothing. */
    no_op_streak: z.number().int().nonnegative().optional(),
  }),
});
export type ScheduledTaskFiredData = z.infer<typeof ScheduledTaskFiredData>;
