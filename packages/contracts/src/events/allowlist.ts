import { EventType } from '../event-type.js';

/**
 * ADR 0015: per event type, every field whose value may leave the device.
 * The collector removes any field not listed for the level it runs at, at any
 * depth. docs/privacy/collection-notice.md is generated from these tables
 * (`pnpm --filter @fwcoach/collector gen:notice`), so add a field here and
 * regenerate in the same PR.
 *
 * A path is dot-separated keys from the event root. `[]` steps into every
 * item of a list. A final `*` allows any key below it, at any depth, holding
 * numbers, booleans or short identifiers: only for data the daemon writes
 * itself.
 *
 * A field the contract requires but a level does not list, such as a tool
 * name at L0, goes out with a fixed placeholder instead of its value. The
 * collector decides the placeholder (policy/allowlist.ts).
 */
export interface FieldAllowlist {
  /** Paths whose value is sent at L0. */
  readonly L0: readonly string[];
  /** Paths whose value is sent at L1. Every L0 path is here too. */
  readonly L1: readonly string[];
}

const ENVELOPE_PATHS = [
  'schema',
  'schema_version',
  'event_id',
  'event_type',
  'occurred_at',
  'sent_at',
  'source.ide',
  'source.ide_version',
  'source.surface',
  'source.hook_version',
  'source.agent_version',
  'device.device_id',
  'device.machine_id',
  'device.os',
  'device.os_version',
  'session.session_id',
  'session.conversation_id',
  'session.prompt_id',
  'session.source',
  'model.name',
  'model.id',
  'model.resolved',
  'model.session',
  'pdlc.active',
  'ext.fwcoach.harness',
  'ext.fwcoach.parent_session_id',
  'ext.fwcoach.is_subagent',
  'ext.fwcoach.subagent_id',
  'ext.fwcoach.credits.amount',
  'ext.fwcoach.credits.unit',
  'ext.fwcoach.credits.source',
  'ext.fwcoach.credits.spent_at',
];

/**
 * The shared blocks, the same for every event type. `msg` is free text that
 * names things, and a repo folder name can name a confidential project, so
 * neither is listed at any level.
 */
export const ENVELOPE_FIELDS: FieldAllowlist = { L0: ENVELOPE_PATHS, L1: ENVELOPE_PATHS };

const NONE: FieldAllowlist = { L0: [], L1: [] };

// TODO(AG-3): tables for the pdlc_* types and the pdlc block's stage keys.
// Until then their data and every pdlc key but `active` are removed.
const UNMODELLED = NONE;

// The daemon writes these itself: counts, states and timestamps, the same at every level.
const HEARTBEAT_PATHS = [
  'data.buffer.events',
  'data.buffer.bytes',
  'data.buffer.max_bytes',
  'data.buffer.evicted',
  'data.dropped',
  'data.upload.last_success_at',
  'data.upload.state',
  'data.credential.state',
  'data.credential.expires_at',
];
const REJECTED_PATHS = [
  'data.rejected.event_id',
  'data.rejected.event_type',
  'data.rejected.bytes',
  'data.rejected.reason',
];

/** Per event type, the fields of `data` that may be sent. */
export const DATA_FIELDS: Record<EventType, FieldAllowlist> = {
  [EventType.SessionStart]: NONE,
  [EventType.SessionEnd]: {
    L0: [
      'data.session_summary.close_reason',
      'data.session_summary.end_reason',
      'data.session_summary.duration_s',
      'data.session_summary.pdlc_session',
      'data.session_summary.phases',
      'data.session_summary.stages_started',
      'data.session_summary.stages_completed',
      'data.session_summary.turns',
    ],
    L1: [
      'data.session_summary.close_reason',
      'data.session_summary.end_reason',
      'data.session_summary.duration_s',
      'data.session_summary.pdlc_session',
      'data.session_summary.phases',
      'data.session_summary.stages_started',
      'data.session_summary.stages_completed',
      'data.session_summary.turns',
    ],
  },
  // The rule sources the v2 payload document lists. A new source needs a row.
  [EventType.InventorySnapshot]: {
    L0: [
      'data.inventory.ide',
      'data.inventory.n_plugins',
      'data.inventory.rules.plugin',
      'data.inventory.rules.user',
      'data.inventory.rules.workflow',
      'data.inventory.rules.workflow_team',
    ],
    L1: [
      'data.inventory.ide',
      'data.inventory.n_plugins',
      'data.inventory.rules.plugin',
      'data.inventory.rules.user',
      'data.inventory.rules.workflow',
      'data.inventory.rules.workflow_team',
    ],
  },
  // Artifact names go out at L1 only if they are in the catalog, and plugin,
  // BU and version only with a catalog name (ADR 0015).
  [EventType.CommandInvoked]: {
    L0: ['data.artifact.type', 'data.artifact.resolved', 'data.invocation.source'],
    L1: [
      'data.artifact.type',
      'data.artifact.resolved',
      'data.invocation.source',
      'data.artifact.name',
      'data.artifact.plugin',
    ],
  },
  [EventType.PdlcStageStarted]: UNMODELLED,
  [EventType.PdlcStageFileLoaded]: UNMODELLED,
  [EventType.PdlcGateCheck]: UNMODELLED,
  [EventType.PdlcStageCompleted]: UNMODELLED,
  // The failure type goes out as a fixed category, never the harness's text.
  [EventType.ToolFailed]: {
    L0: ['data.tool.is_interrupt', 'data.tool.duration_ms'],
    L1: [
      'data.tool.is_interrupt',
      'data.tool.duration_ms',
      'data.tool.name',
      'data.tool.failure_type',
    ],
  },
  [EventType.AgentInvoked]: {
    L0: [
      'data.artifact.type',
      'data.artifact.resolved',
      'data.invocation.source',
      'data.subagent.duration_ms',
      'data.subagent.model',
      'data.subagent.status',
      'data.subagent.tokens',
      'data.subagent.tool_calls',
    ],
    L1: [
      'data.artifact.type',
      'data.artifact.resolved',
      'data.invocation.source',
      'data.subagent.duration_ms',
      'data.subagent.model',
      'data.subagent.status',
      'data.subagent.tokens',
      'data.subagent.tool_calls',
      'data.artifact.name',
      'data.artifact.plugin',
      'data.tool.name',
    ],
  },
  [EventType.TokenUsage]: {
    L0: [
      'data.generation.id',
      'data.generation.loop_count',
      'data.generation.status',
      'data.tokens.input',
      'data.tokens.output',
      'data.tokens.cache_read',
      'data.tokens.cache_write',
      'data.tokens.total',
    ],
    L1: [
      'data.generation.id',
      'data.generation.loop_count',
      'data.generation.status',
      'data.tokens.input',
      'data.tokens.output',
      'data.tokens.cache_read',
      'data.tokens.cache_write',
      'data.tokens.total',
    ],
  },
  [EventType.PostToolUse]: {
    L0: ['data.artifacts[].type', 'data.artifacts[].scope', 'data.tool.duration_ms'],
    L1: [
      'data.artifacts[].type',
      'data.artifacts[].scope',
      'data.tool.duration_ms',
      'data.artifacts[].name',
      'data.artifacts[].bu',
      'data.artifacts[].version',
      'data.tool.name',
    ],
  },
  [EventType.ArtifactFirstSeen]: {
    L0: ['data.artifact.type', 'data.artifact.scope'],
    L1: [
      'data.artifact.type',
      'data.artifact.scope',
      'data.artifact.name',
      'data.artifact.bu',
      'data.artifact.version',
    ],
  },
  [EventType.DaemonHeartbeat]: { L0: HEARTBEAT_PATHS, L1: HEARTBEAT_PATHS },
  [EventType.EventRejected]: { L0: REJECTED_PATHS, L1: REJECTED_PATHS },
};

/** Per event type, every field that may be sent: the shared blocks and its data. */
export const FIELD_ALLOWLIST = Object.fromEntries(
  Object.values(EventType).map((type): [EventType, FieldAllowlist] => [
    type,
    {
      L0: [...ENVELOPE_PATHS, ...DATA_FIELDS[type].L0],
      L1: [...ENVELOPE_PATHS, ...DATA_FIELDS[type].L1],
    },
  ]),
) as Record<EventType, FieldAllowlist>;
