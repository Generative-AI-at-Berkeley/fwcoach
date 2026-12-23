import { EventType } from '../event-type.js';
import { Harness } from '../harness.js';

/**
 * ADR 0015: per event type, every field whose value may leave the device.
 * The collector removes any field not listed for the level it runs at, at any
 * depth. docs/privacy/collection-notice.md is generated from these tables
 * (`pnpm --filter @fwcoach/collector gen:notice`), so add a field here and
 * regenerate in the same PR.
 *
 * A path is dot-separated keys from the event root. `[]` steps into every
 * item of a list.
 *
 * A field the contract requires but a level does not list, such as a tool
 * name at L0, goes out with a fixed placeholder instead of its value. The
 * collector decides the placeholder (policy/allowlist.ts).
 */
/**
 * What the collector sends in place of a name the level or the catalog does
 * not allow (ADR 0015). Several different names share one placeholder, so
 * the backend never reports one as if it were a single skill, tool or server.
 */
export const NamePlaceholder = {
  /** L1, a skill, command, subagent or non-MCP tool name that is not built in or in the catalog. */
  Custom: 'custom',
  /** L1, an MCP tool whose server and tool name are not in the catalog. */
  McpCustom: 'mcp:custom',
  /** Any other string: a name at L0, or a value with the wrong shape. */
  Withheld: 'withheld',
} as const;
export type NamePlaceholder = (typeof NamePlaceholder)[keyof typeof NamePlaceholder];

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
  'ext.fwcoach.orphan',
  'ext.fwcoach.credits.amount',
  'ext.fwcoach.credits.unit',
  'ext.fwcoach.credits.source',
  'ext.fwcoach.credits.spent_at',
  'ext.fwcoach.edit.lines_added',
  'ext.fwcoach.edit.lines_removed',
  'ext.fwcoach.session_kind',
];

/**
 * The shared blocks, the same for every event type. `msg` is free text that
 * names things, and a repo folder name can name a confidential project, so
 * neither is listed at any level.
 */
export const ENVELOPE_FIELDS: FieldAllowlist = { L0: ENVELOPE_PATHS, L1: ENVELOPE_PATHS };

const NONE: FieldAllowlist = { L0: [], L1: [] };

const INVENTORY_COUNTS = [
  'data.inventory.ide',
  'data.inventory.n_plugins',
  'data.inventory.rules.plugin',
  'data.inventory.rules.user',
  'data.inventory.rules.workspace',
  'data.inventory.rules.workflow',
  'data.inventory.rules.workflow_team',
];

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
  'data.drift[].harness',
  'data.drift[].unknown_record_types',
  'data.drift[].unknown_fields',
  'data.drift[].unparsable_lines',
  'data.upload.last_success_at',
  'data.upload.state',
  'data.credential.state',
  'data.credential.expires_at',
];
// Proposed types (AG-4). Counts, durations, categories and model IDs, the same at every level.
const API_ERROR_PATHS = [
  'data.error.status',
  'data.error.type',
  'data.error.category',
  'data.error.stream_cut_cause',
  'data.retry.attempt',
  'data.retry.max_attempts',
  'data.retry.delay_ms',
  'data.retry.source',
  'data.quota.status',
  'data.quota.rate_limit_type',
  'data.quota.resets_at',
];
const COMPACTED_PATHS = [
  'data.compaction.trigger',
  'data.compaction.pre_tokens',
  'data.compaction.post_tokens',
  'data.compaction.duration_ms',
];
const STOP_HOOKS_PATHS = [
  'data.hooks.count',
  'data.hooks.durations_ms[]',
  'data.hooks.error_count',
  'data.hooks.prevented_continuation',
];
const MODEL_FALLBACK_PATHS = [
  'data.fallback.refusal_category',
  'data.fallback.original_model',
  'data.fallback.fallback_model',
];
const TURN_PATHS = ['data.turn.pending_background_agents'];
const SCHEDULED_TASK_PATHS = [
  'data.scheduled_task.cron_kind',
  'data.scheduled_task.task_kind',
  'data.scheduled_task.no_op_streak',
];
const REJECTED_PATHS = [
  'data.rejected.event_id',
  'data.rejected.event_type',
  'data.rejected.bytes',
  'data.rejected.reason',
];

/**
 * Per event type, the fields of `data` that may be sent, and the `ext.fwcoach`
 * fields only that type carries.
 */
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
  // Rule counts are counts, so every scope goes out at both levels. The skill
  // list is names, so it goes out at L1 only: an ID or name outside the
  // catalog as `custom`, and the plugin only with a catalog ID (ADR 0015).
  [EventType.InventorySnapshot]: {
    L0: INVENTORY_COUNTS,
    L1: [
      ...INVENTORY_COUNTS,
      'ext.fwcoach.skills[].id',
      'ext.fwcoach.skills[].name',
      'ext.fwcoach.skills[].scope',
      'ext.fwcoach.skills[].plugin',
      'ext.fwcoach.skills[].content_hash',
      'ext.fwcoach.skills[].modified_at',
      'ext.fwcoach.complete_skill_scopes[]',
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
    L0: [
      'data.tool.is_interrupt',
      'data.tool.duration_ms',
      'ext.fwcoach.denial.kind',
      'ext.fwcoach.denial.before_run',
    ],
    L1: [
      'data.tool.is_interrupt',
      'data.tool.duration_ms',
      'ext.fwcoach.denial.kind',
      'ext.fwcoach.denial.before_run',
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
      'ext.fwcoach.api_provider',
      'ext.fwcoach.aborted_mid_stream',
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
      'ext.fwcoach.api_provider',
      'ext.fwcoach.aborted_mid_stream',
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
  [EventType.ApiError]: { L0: API_ERROR_PATHS, L1: API_ERROR_PATHS },
  [EventType.ContextCompacted]: { L0: COMPACTED_PATHS, L1: COMPACTED_PATHS },
  [EventType.StopHooksRan]: { L0: STOP_HOOKS_PATHS, L1: STOP_HOOKS_PATHS },
  [EventType.ModelFallback]: { L0: MODEL_FALLBACK_PATHS, L1: MODEL_FALLBACK_PATHS },
  [EventType.TurnCompleted]: { L0: TURN_PATHS, L1: TURN_PATHS },
  [EventType.ScheduledTaskFired]: { L0: SCHEDULED_TASK_PATHS, L1: SCHEDULED_TASK_PATHS },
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

// The IDE records `toolFormerData.name` with a `_v2` suffix
// (docs/formats/cursor.md). Without those IDs every IDE tool goes out as `custom`.
const CURSOR_TOOLS = [
  'Agent',
  'ApplyPatch',
  'AskQuestion',
  'CallMcpTool',
  'Delete',
  'Edit',
  'EditNotebook',
  'FetchMcpResource',
  'Glob',
  'Grep',
  'LS',
  'ListMcpResources',
  'MultiEdit',
  'Read',
  'ReadLints',
  'SemanticSearch',
  'Shell',
  'StrReplace',
  'Subagent',
  'SwitchMode',
  'Task',
  'TodoWrite',
  'WebFetch',
  'WebSearch',
  'Write',
  'codebase_search',
  'delete_file',
  'edit_file',
  'edit_file_v2',
  'edit_notebook',
  'fetch_rules',
  'file_search',
  'glob',
  'glob_file_search',
  'grep',
  'grep_search',
  'list_dir',
  'list_mcp_resources',
  'mcp_call',
  'read_file',
  'read_file_v2',
  'read_lints',
  'read_mcp_resource',
  'reapply',
  'run_terminal_cmd',
  'run_terminal_command_v2',
  'search_replace',
  'shell',
  'task_v2',
  'todo_write',
  'update_memory',
  'web_search',
  'write',
] as const;

/**
 * ADR 0015: per-harness built-in tool names that may leave the device at L1.
 * Any tool outside this list for the event's harness goes out as `custom` (or
 * `mcp:custom` for uncataloged MCP tools) unless it is in the tool or MCP
 * server catalog. Lives next to FIELD_ALLOWLIST so both teams review additions.
 */
export const BUILTIN_TOOLS: Record<Harness, readonly string[]> = {
  [Harness.ClaudeCode]: [
    'Agent',
    'AskUserQuestion',
    'Bash',
    'BashOutput',
    'Brief',
    'Config',
    'CronCreate',
    'CronDelete',
    'CronList',
    'Edit',
    'EnterPlanMode',
    'EnterWorktree',
    'ExitPlanMode',
    'ExitWorktree',
    'Glob',
    'Grep',
    'KillBash',
    'KillShell',
    'LS',
    'LSP',
    'ListMcpResourcesTool',
    'Monitor',
    'MultiEdit',
    'NotebookEdit',
    'NotebookRead',
    'PushNotification',
    'Read',
    'ReadMcpResourceTool',
    'RemoteTrigger',
    'ScheduleWakeup',
    'SendMessage',
    'Skill',
    'SlashCommand',
    'Task',
    'TaskCreate',
    'TaskGet',
    'TaskList',
    'TaskOutput',
    'TaskStop',
    'TaskUpdate',
    'TeamCreate',
    'TeamDelete',
    'TodoRead',
    'TodoWrite',
    'ToolSearch',
    'WebFetch',
    'WebSearch',
    'Write',
  ],
  [Harness.Cursor]: CURSOR_TOOLS,
  [Harness.CursorAgent]: [...CURSOR_TOOLS, 'Bash', 'bash'],
  [Harness.Kiro]: [
    'code',
    'controlBashProcess',
    'control_bash_process',
    'delegate',
    'deleteFile',
    'delete_file',
    'executeBash',
    'executePwsh',
    'execute_bash',
    'execute_pwsh',
    'fileSearch',
    'file_search',
    'fsAppend',
    'fsWrite',
    'fs_read',
    'fs_write',
    'getDiagnostics',
    'getProcessOutput',
    'get_process_output',
    'glob',
    'grep',
    'grepSearch',
    'grep_search',
    'introspect',
    'invokeSubAgent',
    // What Kiro IDE 1.6.8 writes as sub_agent_start.toolName (docs/formats/kiro.md).
    'invoke_sub_agent',
    'kiroPowers',
    'knowledge',
    'listDirectory',
    'listProcesses',
    'list_directory',
    'list_processes',
    'readCode',
    'readFile',
    'readMultipleFiles',
    'read_file',
    'searchCode',
    'strReplace',
    'str_replace',
    'taskStatus',
    'thinking',
    'todo_list',
    'updateTaskStatus',
    'use_aws',
    'use_subagent',
    'userInput',
    'webFetch',
    'webSearch',
  ],
};
