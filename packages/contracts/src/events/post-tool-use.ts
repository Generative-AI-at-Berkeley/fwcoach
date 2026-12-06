import { z } from 'zod';

import { TrackedArtifact } from './artifact.js';

/**
 * A tool call that touched tracked artifacts, or any MCP tool call. Only the
 * artifact case has an example so far, so `artifacts` is required until the
 * MCP shape is confirmed.
 */
export const PostToolUseData = z.object({
  artifacts: z.array(TrackedArtifact),
  tool: z.object({
    name: z.string(),
    duration_ms: z.number().nonnegative().optional(),
  }),
});
export type PostToolUseData = z.infer<typeof PostToolUseData>;
