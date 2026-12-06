import { z } from 'zod';

import { InvokedArtifact, Invocation } from './artifact.js';

/** The user ran a slash command. Same artifact shape as `agent_invoked`. */
export const CommandInvokedData = z.object({
  artifact: InvokedArtifact,
  invocation: Invocation,
});
export type CommandInvokedData = z.infer<typeof CommandInvokedData>;
