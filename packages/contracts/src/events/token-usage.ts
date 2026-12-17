import { z } from 'zod';

const count = z.number().int().nonnegative();

/**
 * How a generation ended. `no-data` means the harness recorded the request
 * but not its usage: its token classes are absent, never zero. `unknown`
 * means the harness gave an outcome we do not map; the raw value is never
 * sent, because it can be free text. The Cursor hook sends other strings, so
 * `status` stays a string.
 */
export const GenerationStatus = {
  Completed: 'completed',
  NoData: 'no-data',
  Unknown: 'unknown',
} as const;
export type GenerationStatus = (typeof GenerationStatus)[keyof typeof GenerationStatus];

/**
 * Token counts for one generation. The pipeline only emits this from the
 * Cursor hook today. Claude Code token usage has to come from the session
 * transcripts (AG-2), and Kiro reports credits, not tokens (AG-4).
 *
 * `total` is what the harness reported. Do not recompute it: harnesses
 * disagree on whether cache reads are included.
 */
export const TokenUsageData = z.object({
  generation: z.object({
    id: z.string(),
    // Model requests in the generation. Left out when the harness does not
    // record them: a Cursor bubble whose session record is gone, or a Kiro
    // turn with no requestIds. Never sent as 0.
    loop_count: count.optional(),
    status: z.string(),
  }),
  tokens: z.object({
    input: count.optional(),
    output: count.optional(),
    cache_read: count.optional(),
    cache_write: count.optional(),
    total: count.optional(),
  }),
});
export type TokenUsageData = z.infer<typeof TokenUsageData>;
