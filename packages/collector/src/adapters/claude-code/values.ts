/**
 * Values this adapter writes into event data. They follow the v2 payload
 * examples (plural artifact kinds on invocations, "typed" and "tool" as
 * sources). The contracts keep these as strings until Freshworks confirms
 * the full lists, so the constants live with the adapter for now.
 */
export const ArtifactKind = { Command: 'commands', Agent: 'agents' } as const;

export const InvocationSource = { Typed: 'typed', Tool: 'tool' } as const;

/** The only failure kind Claude Code records as a field. See docs/formats/claude-code.md. */
export const FailureType = { Interrupt: 'interrupt' } as const;

/** Tool names that start a subagent. `Task` is the name before Claude Code 2.x. */
export const AGENT_TOOLS: ReadonlySet<string> = new Set(['Agent', 'Task']);
