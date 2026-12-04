import { z } from 'zod';

export const ToolFailedData = z.object({
  tool: z.object({
    name: z.string(),
    failure_type: z.string(),
    is_interrupt: z.boolean(),
    // The Cursor hook reports sub-millisecond timings, so this is not an int.
    duration_ms: z.number().nonnegative().optional(),
  }),
});
export type ToolFailedData = z.infer<typeof ToolFailedData>;
