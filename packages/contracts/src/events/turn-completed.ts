import { z } from 'zod';

/**
 * PROPOSED (AG-4). A turn ended. Carries the background work still running
 * then. A key the harness did not record is left out, never 0. `0` means
 * none were running.
 */
export const TurnCompletedData = z.object({
  turn: z.object({
    pending_background_agents: z.number().int().nonnegative().optional(),
  }),
});
export type TurnCompletedData = z.infer<typeof TurnCompletedData>;
