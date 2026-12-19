/** Values only Claude Code writes. Shared invocation values are in ../invocation.ts. */

/** `sessionKind` of a background session. */
export const BACKGROUND_SESSION_KIND = 'bg';

/** `provider` on `api-request-route` when Claude Code did not record one. */
export const UNRECORDED_PROVIDER = 'unrecorded';

/** Values of a `system` record's `subtype` that the adapter maps. See docs/formats/claude-code.md. */
export const SystemSubtype = {
  ApiError: 'api_error',
  CompactBoundary: 'compact_boundary',
  StopHookSummary: 'stop_hook_summary',
  ModelRefusalFallback: 'model_refusal_fallback',
  TurnDuration: 'turn_duration',
  ScheduledTaskFire: 'scheduled_task_fire',
} as const;
export type SystemSubtype = (typeof SystemSubtype)[keyof typeof SystemSubtype];

/** The tool the model calls to load a skill. Its result names the skill. */
export const SKILL_TOOL = 'Skill';

/** Tool names that start a subagent. `Task` is the name before Claude Code 2.x. */
export const AGENT_TOOLS: ReadonlySet<string> = new Set(['Agent', 'Task']);
