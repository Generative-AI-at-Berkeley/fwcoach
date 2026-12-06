import { z } from 'zod';

const count = z.number().int().nonnegative();

/**
 * What is installed for one harness on the device. `rules` is keyed by where
 * the rules come from. The set of keys belongs to the Freshworks workflow
 * plugin and can grow, so it is a record, not a fixed object.
 */
export const InventorySnapshotData = z.object({
  inventory: z.object({
    ide: z.string(),
    n_plugins: count.optional(),
    rules: z.record(z.string(), count).optional(),
  }),
});
export type InventorySnapshotData = z.infer<typeof InventorySnapshotData>;
