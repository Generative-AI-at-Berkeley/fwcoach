import { z } from 'zod';

/**
 * Shapes shared by several event types. Kept in one place so a change to how
 * the pipeline describes an artifact lands everywhere at once.
 *
 * The pipeline uses plural `type` values on invocations ("commands",
 * "agents") and singular ones on tracked artifacts ("skill", "rule"), so the
 * two are separate schemas. `type` stays a string until the full list of
 * values is known: an enum would reject new artifact kinds at ingestion.
 */

/** The command or agent that was invoked, on `command_invoked` and `agent_invoked`. */
export const InvokedArtifact = z.object({
  name: z.string(),
  type: z.string(),
  resolved: z.boolean(),
  plugin: z.string().optional(),
});
export type InvokedArtifact = z.infer<typeof InvokedArtifact>;

/** How the invocation started, for example typed by the user or called by a tool. */
export const Invocation = z.object({ source: z.string() });
export type Invocation = z.infer<typeof Invocation>;

/**
 * An installed artifact the agent tracks, on `postToolUse` and `artifact_first_seen`.
 *
 * `bu` and `version` come from a plugin's manifest. A Claude Code user skill
 * is a bare folder with neither, so both are optional. Leave them out rather
 * than inventing a value.
 */
export const TrackedArtifact = z.object({
  name: z.string(),
  type: z.string(),
  bu: z.string().optional(),
  version: z.string().optional(),
  /** Where it is installed, for example "repo" or "user". Not always sent. */
  scope: z.string().optional(),
});
export type TrackedArtifact = z.infer<typeof TrackedArtifact>;
