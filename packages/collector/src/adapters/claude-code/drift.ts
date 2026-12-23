import { FormatDrift } from '../drift.js';
import { RecordType } from './record-type.js';

/**
 * What Claude Code 2.1.295 to 2.1.353 write (docs/formats/claude-code.md).
 * Anything else is counted, so a Claude Code update that changes the format
 * shows up as a number instead of quietly breaking parsing. Add a name here
 * once the format doc says what it is.
 */
const RECORD_TYPES = new Set<string>([
  RecordType.User,
  RecordType.Assistant,
  RecordType.System,
  'attachment',
  RecordType.CostState,
  'api-request',
  'api-request-blob',
  'api-request-shape',
  'mode',
  'permission-mode',
  'session-owner',
  'atis-latch',
  'last-prompt',
  'ai-title',
  'file-history-snapshot',
  'file-history-delta',
  'data-flow-records',
  'tools-used',
  'pr-link',
  'queue-operation',
  'derived-from',
  // Added between 2.1.295 and 2.1.339. None is read.
  'agent-name',
  'api-request-route',
  'artifact-autoreact-ledger',
  'artifact-comment-monitor',
  'continued-in',
  'custom-title',
  'data-flow-incomplete',
  'fork-context-ref',
  'frame-link',
  'isolation-latch',
  // Seen on 2.1.353. Not read: tool calls come from `tool_use` blocks.
  'call-started',
]);

const COMMON = [
  'type',
  'uuid',
  'parentUuid',
  'timestamp',
  'sessionId',
  'session_id',
  'version',
].concat(
  ['cwd', 'gitBranch', 'entrypoint', 'userType', 'isSidechain', 'dataFlowOn', 'agentId'],
  [
    // On user, assistant and system records, added between 2.1.295 and 2.1.337.
    ...['slug', 'sessionKind', 'forkedFrom', 'toolLimits'],
  ],
);

// Fields are checked only on the records the adapter reads, plus the usage
// block, where a new token class would otherwise be dropped without a trace.
const FIELDS: Record<string, ReadonlySet<string>> = {
  [RecordType.User]: new Set([
    ...COMMON,
    ...['message', 'promptId', 'isMeta', 'toolUseResult', 'origin', 'permissionDecision'],
    ...['permissionMode', 'promptSource', 'rowSource', 'sandboxed', 'sentAtMs'],
    ...['serverClassifierContext', 'sourceToolAssistantUUID', 'sourceToolUseID'],
    ...['toolResultFileRefusal', 'toolResultScreened', 'turnCompanion', 'turnOrigin'],
    ...['turnPosition', 'turnPromptId'],
    // Queued and scheduled prompts
    ...['queuePriority', 'queueSkipAttachments', 'queueSkipSlashCommands', 'queueTranscriptOnly'],
    ...['scheduledFireId', 'scheduledTaskId', 'wakeupSource', 'wakeupText'],
    // Prompt bookkeeping
    ...['brief', 'classifierBoundary', 'holdsPersonsWords', 'hookText', 'hookTextLead'],
    ...['imagePasteIds', 'interruptedByCancel', 'interruptedMessageId', 'isCompactSummary'],
    ...['isVisibleInTranscriptOnly', 'joinedNoticeLengths', 'joinedNoticeOwn'],
    ...['joinedNoticeRunIds', 'noCommandRan', 'ownNote', 'refusedMessageId'],
    ...['resultEndsInWaitingNote', 'retractedMessageUuids', 'summarizedTurnPromptUuids'],
    ...['textAuthors', 'turnAttributionKey', 'userFeedback'],
    // Tool results
    ...['executedInput', 'interruptedBySendNow', 'mcpCallNotReadOnly', 'mcpMeta'],
    ...['sandboxViolations', 'toolCallEnded', 'toolDenialBeforeRun', 'toolDenialKind'],
    ...['toolEndsTurn', 'toolResultRemedy', 'toolResultWriteKind'],
  ]),
  [RecordType.Assistant]: new Set([
    ...COMMON,
    ...['message', 'requestId', 'advisorModel', 'apiBlockIndex', 'attributionAgent'],
    ...['attributionSkill', 'effort', 'madeBy', 'perTurnEffort', 'promptCacheRequested'],
    ...['requestRef', 'requestedModel', 'serverClassifierRequest', 'staysIfReplyIsCut'],
    ...['thinkingDisplay', 'thinkingDurationMs', 'toolInputStreamMs', 'wireIngestContext'],
    ...['wireToolInputs', 'attributionMcpServer', 'attributionMcpTool', 'namesPlanFile'],
    ...['requestSessionId', 'supersedesUuids'],
    // API errors, written on a `<synthetic>` reply
    ...['apiError', 'apiErrorParams', 'apiErrorStatus', 'apiErrorType', 'error'],
    ...['failedResponseHadNoToolCall', 'isAbortedMidStream', 'isApiErrorMessage', 'quotaLimits'],
    ...['streamCutCause', 'truncatedAfterOutput'],
  ]),
  [RecordType.System]: new Set([
    ...COMMON,
    'content',
    'durationMs',
    'isMeta',
    'messageCount',
    'subtype',
    'level',
    // turn_duration
    'pendingBackgroundAgentCount',
    // stop_hook_summary
    ...['failedHookErrorIndexes', 'hasOutput', 'hookAdditionalContext', 'hookCount', 'hookErrors'],
    ...['hookInfos', 'preventedContinuation', 'stopReason', 'toolUseID'],
    // api_error
    ...['error', 'maxRetries', 'retryAttempt', 'retryInMs', 'source'],
    // compact_boundary
    ...['compactMetadata', 'logicalParentUuid'],
    // scheduled_task_fire
    ...['cron', 'cronKind', 'foldedUuids', 'noOpStreak', 'prompt', 'streakStartedAt', 'taskId'],
    'taskKind',
    // model_refusal_fallback
    ...['apiRefusalCategory', 'apiRefusalCyberVerification', 'apiRefusalExplanation'],
    ...['direction', 'fallbackModel', 'originalModel', 'refusedUserMessageUuid'],
    ...['requestId', 'retractedMessageUuids', 'scope', 'trigger'],
    // informational, local_command
    ...['tag', 'commandRun', 'contextUsage', 'usageReport'],
  ]),
  [RecordType.CostState]: new Set([
    ...['type', 'sessionId', 'modelUsage', 'hasUnknownModelCost', 'startTime', 'totalCostUSD'],
    ...['totalAPIDuration', 'totalAPIDurationWithoutRetries', 'totalDuration'],
    ...['totalLinesAdded', 'totalLinesRemoved', 'totalToolDuration'],
  ]),
  usage: new Set([
    ...['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'],
    ...['cache_creation', 'output_tokens_details', 'server_tool_use', 'service_tier'],
    ...['inference_geo', 'iterations', 'speed', 'fallback_credit'],
  ]),
};

/** Claude Code's drift counter: the shared one with this format's spec. */
export class DriftCounter extends FormatDrift {
  constructor(onNew?: (name: string) => void) {
    super({ recordTypes: RECORD_TYPES, fields: FIELDS }, onNew);
  }

  /** Checks one record's type and keys. `usage` is its message.usage, if any. */
  check(type: unknown, keys: readonly string[], usage?: readonly string[]): void {
    if (!this.recordType(type)) return;
    this.fields(type, keys);
    if (usage !== undefined) this.fields('usage', usage);
  }
}
