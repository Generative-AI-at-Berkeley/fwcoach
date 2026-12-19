import { z } from 'zod';

const count = z.number().int().nonnegative();

/** What started a compaction. */
export const CompactionTrigger = { Auto: 'auto', Manual: 'manual' } as const;
export type CompactionTrigger = (typeof CompactionTrigger)[keyof typeof CompactionTrigger];

/**
 * PROPOSED (AG-4). The harness summarised the conversation to free context.
 * Token counts are the context size before and after. A key the harness did
 * not record is left out, never 0. The summary text is never read.
 */
export const ContextCompactedData = z.object({
  compaction: z.object({
    trigger: z.enum([CompactionTrigger.Auto, CompactionTrigger.Manual]).optional(),
    pre_tokens: count.optional(),
    post_tokens: count.optional(),
    duration_ms: z.number().nonnegative().optional(),
  }),
});
export type ContextCompactedData = z.infer<typeof ContextCompactedData>;
