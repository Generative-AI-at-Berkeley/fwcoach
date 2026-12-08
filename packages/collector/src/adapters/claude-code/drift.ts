import { FormatDrift } from '../drift.js';
import { RecordType } from './record-type.js';

/**
 * What Claude Code 2.1.332 and 2.1.336 write (docs/formats/claude-code.md).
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
]);

const COMMON = [
  'type',
  'uuid',
  'parentUuid',
  'timestamp',
  'sessionId',
  'session_id',
  'version',
].concat(['cwd', 'gitBranch', 'entrypoint', 'userType', 'isSidechain', 'dataFlowOn', 'agentId']);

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
  ]),
  [RecordType.Assistant]: new Set([
    ...COMMON,
    ...['message', 'requestId', 'advisorModel', 'apiBlockIndex', 'attributionAgent'],
    ...['attributionSkill', 'effort', 'madeBy', 'perTurnEffort', 'promptCacheRequested'],
    ...['requestRef', 'requestedModel', 'serverClassifierRequest', 'staysIfReplyIsCut'],
    ...['thinkingDisplay', 'thinkingDurationMs', 'toolInputStreamMs', 'wireIngestContext'],
    ...['wireToolInputs'],
  ]),
  [RecordType.System]: new Set([
    ...COMMON,
    'content',
    'durationMs',
    'isMeta',
    'messageCount',
    'subtype',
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
