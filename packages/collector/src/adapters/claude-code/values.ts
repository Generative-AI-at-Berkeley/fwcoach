/**
 * Values this adapter writes into event data. They follow the v2 payload
 * examples (plural artifact kinds on invocations, "typed" and "tool" as
 * sources). The contracts keep these as strings until Freshworks confirms
 * the full lists, so the constants live with the adapter for now.
 */
export const ArtifactKind = { Command: 'commands', Agent: 'agents', Skill: 'skills' } as const;

export const InvocationSource = { Typed: 'typed', Tool: 'tool' } as const;

export const FailureType = { Error: 'error', Interrupt: 'interrupt' } as const;

/** The tool the model calls to load a skill. Its result names the skill. */
export const SKILL_TOOL = 'Skill';

/** Tool names that start a subagent. `Task` is the name before Claude Code 2.x. */
export const AGENT_TOOLS: ReadonlySet<string> = new Set(['Agent', 'Task']);
