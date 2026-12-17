/** Values only Claude Code writes. Shared invocation values are in ../invocation.ts. */

/** The only failure kind Claude Code records as a field. See docs/formats/claude-code.md. */
export const FailureType = { Interrupt: 'interrupt' } as const;

/** The tool the model calls to load a skill. Its result names the skill. */
export const SKILL_TOOL = 'Skill';

/** Tool names that start a subagent. `Task` is the name before Claude Code 2.x. */
export const AGENT_TOOLS: ReadonlySet<string> = new Set(['Agent', 'Task']);
