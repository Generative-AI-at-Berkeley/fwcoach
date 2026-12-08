import { z } from 'zod';

import { TrackedArtifact } from './artifact.js';

/** The agent saw an installed artifact for the first time on this device. */
export const ArtifactFirstSeenData = z.object({
  artifact: TrackedArtifact,
});
export type ArtifactFirstSeenData = z.infer<typeof ArtifactFirstSeenData>;
