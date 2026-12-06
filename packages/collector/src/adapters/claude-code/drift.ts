import type { DriftCounts } from '../types.js';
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

// Names are format keys, never values. Cap them anyway so a runaway format
// cannot grow the counts without bound.
const MAX_NAMES = 200;

// A record type or field key is a short identifier. A corrupt line can put
// any text in either, and names go to logs and the heartbeat, so anything
// else is counted under one bucket and never echoed.
const SAFE_NAME = /^[a-z][\w-]{0,63}$/;
const OTHER = '(other)';
const safe = (name: string): string => (SAFE_NAME.test(name) ? name : OTHER);

/**
 * Counts format drift across passes. Names are reported the first time they
 * are seen. Every count is cumulative since the adapter was created, so a
 * reader wanting a per-interval figure diffs two snapshots.
 */
export class DriftCounter {
  private readonly counts: DriftCounts = {
    unknownRecordTypes: 0,
    unknownFields: 0,
    unparsableLines: 0,
    namesDropped: 0,
    names: {},
  };

  constructor(private readonly onNew: (name: string) => void = () => undefined) {}

  unparsable(): void {
    this.counts.unparsableLines += 1;
  }

  /** Checks one record's type and keys. `usage` is its message.usage, if any. */
  check(type: unknown, keys: readonly string[], usage?: readonly string[]): void {
    const name = typeof type === 'string' ? type : '(none)';
    if (!RECORD_TYPES.has(name)) {
      this.counts.unknownRecordTypes += 1;
      this.note(`record:${typeof type === 'string' ? safe(name) : name}`);
      return;
    }
    this.fields(name, keys);
    if (usage !== undefined) this.fields('usage', usage);
  }

  snapshot(): DriftCounts {
    return { ...this.counts, names: { ...this.counts.names } };
  }

  private fields(scope: string, keys: readonly string[]): void {
    const known = FIELDS[scope];
    if (known === undefined) return;
    for (const key of keys) {
      if (known.has(key)) continue;
      this.counts.unknownFields += 1;
      this.note(`field:${scope}.${safe(key)}`);
    }
  }

  private note(name: string): void {
    const seen = this.counts.names[name];
    if (seen !== undefined) this.counts.names[name] = seen + 1;
    else if (Object.keys(this.counts.names).length < MAX_NAMES) {
      this.counts.names[name] = 1;
      this.onNew(name);
    } else {
      // Still in the totals above, just without a name of its own.
      this.counts.namesDropped += 1;
    }
  }
}
