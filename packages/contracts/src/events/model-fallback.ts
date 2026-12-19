import { z } from 'zod';

/**
 * PROPOSED (AG-4). The model refused a request and the harness switched to
 * another model. Model IDs and the refusal category only: the refusal
 * explanation is never read. A key the harness did not record is left out.
 */
export const ModelFallbackData = z.object({
  fallback: z.object({
    /** The category the API gave for the refusal, for example `cyber`. */
    refusal_category: z.string().max(128).optional(),
    original_model: z.string().max(128).optional(),
    fallback_model: z.string().max(128).optional(),
  }),
});
export type ModelFallbackData = z.infer<typeof ModelFallbackData>;
