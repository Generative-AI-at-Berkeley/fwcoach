import { EventType, GenerationStatus } from '@fwcoach/contracts';

import type { Observation } from '../types.js';
import type { KiroDrift } from './drift.js';

/** Where the credit amount on a turn's event was read (docs/formats/kiro.md). */
export const TURN_CREDIT_SOURCE = 'kiro:messages.jsonl#usage_summary';
export const CREDIT_UNIT = 'credit';

/** Facts about the session that every observation from it shares. */
export interface SessionFacts {
  sessionId: string;
  repoName: string | null;
  model: string | null;
}

/** One `messages.jsonl` line, after JSON parsing. Only the fields we read are typed. */
interface Line {
  id: string;
  timestamp: string;
  payload: Record<string, unknown>;
}

/**
 * Every payload type Kiro 1.6.8 wrote in our test sessions. Anything else is
 * counted as drift. Add a name once docs/formats/kiro.md says what it is.
 */
const KNOWN_TYPES = new Set([
  'agent_note',
  'user',
  'turn_start',
  'steering_inclusion',
  'session_metadata',
  'tool_call',
  'pending_interaction',
  'assistant',
  'interaction_resolved',
  'tool_result',
  'usage_summary',
  'session_event',
  'turn_end',
  'session_start',
]);

export interface ParseResult {
  observations: Observation[];
  /** How many of the given lines were consumed: everything up to the last `turn_end`. */
  consumed: number;
}

/**
 * Turns complete turns into observations. A turn runs from `turn_start` to
 * `turn_end`. Lines after the last `turn_end` are not consumed, so a turn Kiro
 * is still writing is read whole on a later pass, with its credits. This is
 * also how a session that is open in Kiro is skipped without reading its lease.
 *
 * Only ids, timestamps, tool names, success flags and credit numbers are read.
 * Never `content`, `args`, `command`, `filePath` or `_meta` (docs/formats/kiro.md).
 */
export function parseTurns(
  rawLines: readonly string[],
  facts: SessionFacts,
  drift: KiroDrift,
): ParseResult {
  const lines: (Line | null)[] = rawLines.map((raw) => toLine(raw, drift));
  let lastEnd = -1;
  lines.forEach((line, i) => {
    if (line?.payload['type'] === 'turn_end') lastEnd = i;
  });

  const observations: Observation[] = [];
  // Tool names by call id, so a failed result can name its tool. Calls and
  // results are in the same turn, and only whole turns are read.
  const toolNames = new Map<string, string>();
  for (const line of lines.slice(0, lastEnd + 1)) {
    if (line === null) continue;
    const type = line.payload['type'];
    if (typeof type !== 'string' || !KNOWN_TYPES.has(type)) {
      drift.record(`record:${typeof type === 'string' ? type : '(none)'}`);
      continue;
    }
    if (type === 'tool_call') {
      const id = str(line.payload['toolCallId']);
      const name = str(line.payload['toolName']);
      if (id !== null && name !== null) toolNames.set(id, name);
    } else if (type === 'tool_result') {
      const failed = toolFailure(line, facts, toolNames);
      if (failed !== null) observations.push(failed);
    } else if (type === 'usage_summary') {
      const usage = turnUsage(line, facts, drift);
      if (usage !== null) observations.push(usage);
    }
  }
  return { observations, consumed: lastEnd + 1 };
}

function toLine(raw: string, drift: KiroDrift): Line | null {
  if (raw.trim() === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    drift.unparsable();
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  const id = str(record['id']);
  const timestamp = str(record['timestamp']);
  const payload = record['payload'];
  if (id === null || timestamp === null || typeof payload !== 'object' || payload === null) {
    drift.record('record:missing-id-timestamp-or-payload');
    return null;
  }
  return { id, timestamp, payload: payload as Record<string, unknown> };
}

function base(
  line: Line,
  facts: SessionFacts,
): Pick<Observation, 'occurredAt' | 'sourceKey' | 'session' | 'model' | 'repoName'> {
  return {
    occurredAt: line.timestamp,
    // The line's own id, scoped to the session. A tuple of turn and type would
    // collide: creditSplit is written several times per turn.
    sourceKey: [facts.sessionId, line.id],
    session: { sessionId: facts.sessionId, promptId: str(line.payload['turnId']) },
    model: { name: facts.model },
    repoName: facts.repoName,
  };
}

/**
 * One event per completed turn, carrying the turn's credits. Kiro records no
 * token counts, so `tokens` is empty: not measured, never zero.
 */
function turnUsage(line: Line, facts: SessionFacts, drift: KiroDrift): Observation | null {
  const summaries = line.payload['promptTurnSummaries'];
  if (!Array.isArray(summaries)) return null;
  let amount = 0;
  let found = false;
  for (const summary of summaries as unknown[]) {
    if (typeof summary !== 'object' || summary === null) continue;
    const s = summary as Record<string, unknown>;
    const usage = s['usage'];
    if (typeof usage !== 'number' || !Number.isFinite(usage) || usage < 0) continue;
    if (s['unit'] !== CREDIT_UNIT) {
      // A unit we have not seen. Count it rather than add it to credits.
      drift.record(`field:unit:${typeof s['unit'] === 'string' ? s['unit'] : '(none)'}`);
      continue;
    }
    amount += usage;
    found = true;
  }
  if (!found) return null;

  const turnId = str(line.payload['turnId']) ?? line.id;
  const requestIds = line.payload['requestIds'];
  // Every usage_summary we saw lists its requests. If one does not, the count
  // below is not a measurement, so it is flagged as drift.
  if (!Array.isArray(requestIds)) drift.record('field:usage_summary.requestIds-missing');
  const status = str(line.payload['status']);
  return {
    ...base(line, facts),
    type: EventType.TokenUsage,
    msg: 'token_usage',
    credits: {
      amount,
      unit: CREDIT_UNIT,
      source: TURN_CREDIT_SOURCE,
      spent_at: line.timestamp,
    },
    data: {
      generation: {
        id: turnId,
        // Model requests in the turn, which Kiro lists. Measured, not guessed.
        loop_count: Array.isArray(requestIds) ? requestIds.length : 0,
        status: status === 'success' ? GenerationStatus.Completed : (status ?? 'unknown'),
      },
      tokens: {},
    },
  };
}

function toolFailure(
  line: Line,
  facts: SessionFacts,
  toolNames: ReadonlyMap<string, string>,
): Observation | null {
  if (line.payload['success'] !== false) return null;
  const callId = str(line.payload['toolCallId']);
  const name = (callId !== null ? toolNames.get(callId) : undefined) ?? 'unknown';
  return {
    ...base(line, facts),
    type: EventType.ToolFailed,
    msg: `tool failed: ${name}`,
    data: { tool: { name, failure_type: 'error', is_interrupt: false } },
  };
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}
