import { EventType, GenerationStatus } from '@fwcoach/contracts';

import { FormatDrift } from '../drift.js';
import { ArtifactKind, InvocationSource } from '../invocation.js';
import type { Observation } from '../types.js';

/** Where the credit amount on a turn's event was read (docs/formats/kiro.md). */
export const TURN_CREDIT_SOURCE = 'kiro:messages.jsonl#usage_summary';
export const CREDIT_UNIT = 'credit';
/**
 * Where the auxiliary credits were read: Kiro's per-session housekeeping,
 * which `usage_summary` does not include. The rollup keys on this source.
 */
export const AUXILIARY_CREDIT_SOURCE = 'kiro:messages.jsonl#creditSplit.auxiliary';
/**
 * One generation per session for the auxiliary credits. The amount is a
 * running session value, and the rollup keeps the newest value of a
 * generation, so repeating it every turn counts it once.
 */
const AUXILIARY_GENERATION = 'auxiliary';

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
  'sub_agent_start',
  'sub_agent_complete',
]);

/** Kiro's subagent outcomes that map to a status on `agent_invoked`. Anything else is drift. */
const SUBAGENT_STATUS: Readonly<Partial<Record<string, GenerationStatus>>> = {
  success: GenerationStatus.Completed,
};

/**
 * Sub-execution IDs become a file name and part of an event ID, so anything
 * that is not a plain UUID-like token is skipped.
 */
export const SUB_EXECUTION_ID = /^[\w-]{1,128}$/;
/** Subagent names Kiro wrote, like `spec-task-execution`. Anything else is sent as unknown. */
const SUBAGENT_NAME = /^[\w.-]{1,128}$/;
const UNKNOWN = 'unknown';

/** Kiro's turn outcomes that map to a GenerationStatus. Anything else is drift. */
const TURN_STATUS: Readonly<Partial<Record<string, GenerationStatus>>> = {
  success: GenerationStatus.Completed,
};

/** Kiro's drift counter: the shared one with this format's record types. */
export function kiroDrift(onNew?: (name: string) => void): FormatDrift {
  return new FormatDrift({ recordTypes: KNOWN_TYPES, fields: {} }, onNew);
}

/** Facts about the session that every observation from it shares. */
export interface SessionFacts {
  sessionId: string;
  repoName: string | null;
  model: string | null;
}

/** One `messages.jsonl` line. Only the fields we read are typed. */
interface Line {
  id: string;
  timestamp: string;
  payload: Record<string, unknown>;
}

/** A raw line after a first, silent parse: a line, or the reason it is not one. */
type Parsed = { line: Line } | { bad: 'unparsable' | 'shape' };

export interface ParseResult {
  observations: Observation[];
  /** How many of the given lines were consumed: everything up to the last `turn_end`. */
  consumed: number;
  /**
   * Sub-executions that finished inside the consumed turns. Their files under
   * `sub-executions/` are complete by then, so each is read once, whole.
   */
  completedSubExecutions: string[];
}

/**
 * Turns complete turns into observations. A turn runs from `turn_start` to
 * `turn_end`. Lines after the last `turn_end` are not consumed, so a turn Kiro
 * is still writing is read whole on a later pass, with its credits. This is
 * also how a session that is open in Kiro is skipped without reading its lease.
 *
 * Drift is counted only for consumed lines, so a bad line in a turn that is
 * still open is counted once, when its turn completes, not on every pass.
 *
 * Only ids, timestamps, tool names, success flags, credit numbers and request
 * counts are read. Never `content`, `args`, `command`, `filePath` or `_meta`.
 */
export function parseTurns(
  rawLines: readonly string[],
  facts: SessionFacts,
  drift: FormatDrift,
): ParseResult {
  const parsed = rawLines.map(silentParse);
  let lastEnd = -1;
  parsed.forEach((p, i) => {
    if ('line' in p && p.line.payload['type'] === 'turn_end') lastEnd = i;
  });

  const observations: Observation[] = [];
  const completedSubExecutions: string[] = [];
  // Tool names by call id, so a failed result can name its tool. Calls and
  // results are in the same turn, and only whole turns are read.
  const toolNames = new Map<string, string>();
  // sub_agent_start lines by sub-execution, so the completion can name the
  // agent and measure the run. Start and complete are in the same turn.
  const starts = new Map<string, Line>();
  // The newest creditSplit with an auxiliary number in the turn being read.
  let split: { line: Line; amount: number } | null = null;
  for (const p of parsed.slice(0, lastEnd + 1)) {
    if ('bad' in p) {
      if (p.bad === 'unparsable') drift.unparsable();
      else drift.recordType(undefined);
      continue;
    }
    const { line } = p;
    const type = line.payload['type'];
    if (!drift.recordType(type)) continue;
    if (type === 'tool_call') {
      const id = str(line.payload['toolCallId']);
      const name = str(line.payload['toolName']);
      if (id !== null && name !== null) toolNames.set(id, name);
    } else if (type === 'tool_result') {
      const failed = toolFailure(line, facts, toolNames);
      if (failed !== null) observations.push(failed);
    } else if (type === 'turn_start') {
      split = null;
    } else if (type === 'session_metadata') {
      const amount = auxiliaryAmount(line);
      if (amount !== null) split = { line, amount };
    } else if (type === 'turn_end') {
      if (split !== null) observations.push(auxiliaryUsage(split.line, split.amount, facts));
      split = null;
    } else if (type === 'usage_summary') {
      const usage = turnUsage(line, facts, drift);
      if (usage !== null) observations.push(usage);
    } else if (type === 'sub_agent_start') {
      const id = subExecutionId(line);
      if (id !== null) starts.set(id, line);
    } else if (type === 'sub_agent_complete') {
      const id = subExecutionId(line);
      if (id === null) {
        drift.unknownValue('sub_agent_complete', 'subSessionId');
        continue;
      }
      observations.push(agentInvoked(line, starts.get(id), facts, drift));
      completedSubExecutions.push(id);
    }
  }
  return { observations, consumed: lastEnd + 1, completedSubExecutions };
}

/**
 * Reads one finished sub-execution file. Its events go out under the parent
 * session with the subagent link, so they roll up into it (ADR 0003).
 *
 * Only failed tools are emitted. Kiro writes no usage_summary here: the
 * parent turn's credits already include the subagent's, so emitting any
 * credits from this file would count them twice.
 */
export function parseSubExecution(
  rawLines: readonly string[],
  facts: SessionFacts,
  subId: string,
  drift: FormatDrift,
): Observation[] {
  const observations: Observation[] = [];
  const toolNames = new Map<string, string>();
  const link = { parentSessionId: facts.sessionId, subagentId: subId };
  for (const raw of rawLines) {
    const p = silentParse(raw);
    if ('bad' in p) {
      if (p.bad === 'unparsable') drift.unparsable();
      else drift.recordType(undefined);
      continue;
    }
    const { line } = p;
    const type = line.payload['type'];
    if (!drift.recordType(type)) continue;
    if (type === 'tool_call') {
      const id = str(line.payload['toolCallId']);
      const name = str(line.payload['toolName']);
      if (id !== null && name !== null) toolNames.set(id, name);
    } else if (type === 'tool_result') {
      const failed = toolFailure(line, facts, toolNames);
      if (failed !== null) {
        observations.push({
          ...failed,
          sourceKey: [facts.sessionId, subId, line.id],
          subagent: link,
        });
      }
    } else if (type === 'usage_summary') {
      // Not seen on Kiro 1.6.8. If it appears, the roll-up rule above may no
      // longer hold, so it is counted and the credits are not sent.
      drift.unknownValue('sub-execution', 'usage_summary');
    }
  }
  return observations;
}

function subExecutionId(line: Line): string | null {
  const id = str(line.payload['subSessionId']);
  return id !== null && SUB_EXECUTION_ID.test(id) ? id : null;
}

/**
 * One `agent_invoked` per finished subagent, under the parent session. Kiro
 * records no subagent model or token total, so those stay null or left out.
 * The parent turn's credits already include the run (docs/formats/kiro.md).
 */
function agentInvoked(
  complete: Line,
  start: Line | undefined,
  facts: SessionFacts,
  drift: FormatDrift,
): Observation {
  const rawName = start === undefined ? null : str(start.payload['subAgentName']);
  const name = rawName !== null && SUBAGENT_NAME.test(rawName) ? rawName : null;
  const tool = start === undefined ? null : str(start.payload['toolName']);
  const rawStatus = str(complete.payload['status']);
  const status = rawStatus === null ? undefined : SUBAGENT_STATUS[rawStatus];
  if (status === undefined) drift.unknownValue('sub_agent_complete', 'status');
  const duration =
    start === undefined ? NaN : Date.parse(complete.timestamp) - Date.parse(start.timestamp);
  return {
    ...base(complete, facts),
    session: { sessionId: facts.sessionId, promptId: str(complete.payload['parentExecutionId']) },
    type: EventType.AgentInvoked,
    msg: 'agent invoked',
    data: {
      artifact: { name: name ?? UNKNOWN, type: ArtifactKind.Agent, resolved: name !== null },
      invocation: { source: InvocationSource.Tool },
      ...(tool !== null && SUBAGENT_NAME.test(tool) && { tool: { name: tool } }),
      // Without a start line there is nothing to measure from, so no subagent block.
      ...(Number.isFinite(duration) &&
        duration >= 0 && {
          subagent: {
            duration_ms: duration,
            model: null,
            status: status ?? GenerationStatus.Unknown,
          },
        }),
    },
  };
}

function silentParse(raw: string): Parsed {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { bad: 'unparsable' };
  }
  // Valid JSON that is not a line object (a number, a string, an array) is
  // still a line we cannot use, so it is counted too.
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { bad: 'unparsable' };
  }
  const record = value as Record<string, unknown>;
  const id = str(record['id']);
  const timestamp = str(record['timestamp']);
  const payload = record['payload'];
  if (id === null || timestamp === null || typeof payload !== 'object' || payload === null) {
    return { bad: 'shape' };
  }
  return { line: { id, timestamp, payload: payload as Record<string, unknown> } };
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
function turnUsage(line: Line, facts: SessionFacts, drift: FormatDrift): Observation | null {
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
      // A unit we have not seen. Counted by field name, never by its value.
      drift.unknownValue('usage_summary', 'unit');
      continue;
    }
    amount += usage;
    found = true;
  }
  if (!found) return null;

  const rawStatus = str(line.payload['status']);
  const status = rawStatus === null ? undefined : TURN_STATUS[rawStatus];
  if (status === undefined) drift.unknownValue('usage_summary', 'status');
  const requestIds = line.payload['requestIds'];
  // Every usage_summary we saw lists its requests. Without the list there is
  // no measurement, so loop_count is left out rather than sent as 0.
  if (!Array.isArray(requestIds)) drift.unknownValue('usage_summary', 'requestIds');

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
        id: str(line.payload['turnId']) ?? line.id,
        ...(Array.isArray(requestIds) && { loop_count: requestIds.length }),
        status: status ?? GenerationStatus.Unknown,
      },
      tokens: {},
    },
  };
}

/** The `auxiliary` number of a `creditSplit` line, or null on any other line. */
function auxiliaryAmount(line: Line): number | null {
  if (line.payload['key'] !== 'creditSplit') return null;
  const value = line.payload['value'];
  if (typeof value !== 'object' || value === null) return null;
  const amount = (value as Record<string, unknown>)['auxiliary'];
  return typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 ? amount : null;
}

/**
 * The auxiliary credits as of the end of a turn (docs/formats/kiro.md,
 * "Tokens and credits"). Its own event, so the turn's credits stay what
 * `usage_summary` says and the total matches what Kiro bills.
 */
function auxiliaryUsage(line: Line, amount: number, facts: SessionFacts): Observation {
  return {
    ...base(line, facts),
    type: EventType.TokenUsage,
    msg: 'token_usage',
    credits: {
      amount,
      unit: CREDIT_UNIT,
      source: AUXILIARY_CREDIT_SOURCE,
      spent_at: line.timestamp,
    },
    data: {
      generation: { id: AUXILIARY_GENERATION, status: GenerationStatus.Completed },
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
    // Kiro records only `success: false`, not why or whether it was an
    // interrupt, so failure_type and is_interrupt are left out (not recorded).
    data: { tool: { name } },
  };
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}
