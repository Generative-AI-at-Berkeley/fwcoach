import { z } from 'zod';

/**
 * Every `event_type` in the v2 payload document, then the ones we have
 * proposed (docs/contracts/proposed-fields.md). Add a value here, a data
 * schema in `events/`, and a fixture in the same PR.
 */
export const EventType = {
  SessionStart: 'sessionStart',
  SessionEnd: 'sessionEnd',
  InventorySnapshot: 'inventory_snapshot',
  CommandInvoked: 'command_invoked',
  PdlcStageStarted: 'pdlc_stage_started',
  PdlcStageFileLoaded: 'pdlc_stage_file_loaded',
  PdlcGateCheck: 'pdlc_gate_check',
  PdlcStageCompleted: 'pdlc_stage_completed',
  ToolFailed: 'tool_failed',
  AgentInvoked: 'agent_invoked',
  TokenUsage: 'token_usage',
  PostToolUse: 'postToolUse',
  ArtifactFirstSeen: 'artifact_first_seen',
  DaemonHeartbeat: 'daemon_heartbeat',
  EventRejected: 'event_rejected',
  // PROPOSED, NOT ACCEPTED (AG-4). Harness facts the v2 types have no place for.
  ApiError: 'api_error',
  ContextCompacted: 'context_compacted',
  StopHooksRan: 'stop_hooks_ran',
  ModelFallback: 'model_fallback',
  TurnCompleted: 'turn_completed',
  ScheduledTaskFired: 'scheduled_task_fired',
} as const;
export type EventType = (typeof EventType)[keyof typeof EventType];

export const EventTypeSchema = z.enum(Object.values(EventType) as [EventType, ...EventType[]]);
