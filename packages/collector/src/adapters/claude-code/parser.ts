import { EventType } from '@fwcoach/contracts';
import { z } from 'zod';

import type { Observation } from '../types.js';
import type { DriftCounter } from './drift.js';
import { type AgentLookup, type Base, isObject, isTime, type Json, str } from './record.js';
import { tokenUsage } from './tokens.js';
import { onAssistant, onUser } from './tools.js';

/**
 * Everything needed to continue a transcript where the last pass stopped, so
 * a resumed read emits exactly what one full read would. Stored in the
 * adapter's cursor, on this machine only.
 */
export const FileState = z.object({
  /** Bytes consumed. */
  o: z.number().int().nonnegative(),
  /** Lines consumed, for records that have no uuid. */
  l: z.number().int().nonnegative(),
  /** Set once sessionStart has been emitted. */
  s: z.literal(1).optional(),
  /** Last record timestamp. cost-state has none of its own. */
  t: z.string().optional(),
  /** Folder name of the last cwd. Never the path. */
  r: z.string().optional(),
  /** Tool calls still waiting for a result: id to [tool name, timestamp]. */
  p: z.record(z.string(), z.tuple([z.string(), z.string()])),
  /** The last response counted for tokens. */
  m: z.string().optional(),
  /** Set when this subagent file had no parent transcript on its first read. */
  x: z.literal(1).optional(),
});
export type FileState = z.infer<typeof FileState>;

export const freshState = (): FileState => ({ o: 0, l: 0, p: {} });

export interface ParseContext {
  /** The session the events belong to: the parent's, or an orphan's own. */
  sessionId: string;
  /** Prefix of every sourceKey. Unique per file, so line numbers never collide. */
  scope: readonly string[];
  agentType: AgentLookup;
  drift: DriftCounter;
  /** Set for a subagent file. A non-orphan subagent never starts or ends a session. */
  subagent?: NonNullable<Observation['subagent']>;
}

/** Last path segment of a working directory, for either separator. */
function folderName(cwd: string): string | undefined {
  return cwd.split(/[\\/]/).findLast((part) => part.length > 0);
}

/**
 * Turns transcript lines into observations, updating `state` as it goes.
 * Reads only the fields listed in docs/formats/claude-code.md. Text, tool
 * inputs and tool output are never touched.
 */
export function parseLines(
  lines: readonly string[],
  state: FileState,
  ctx: ParseContext,
): Observation[] {
  const out: Observation[] = [];
  for (const line of lines) {
    state.l += 1;
    if (line.trim() === '') continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      ctx.drift.unparsable();
      continue;
    }
    if (!isObject(record)) {
      ctx.drift.unparsable();
      continue;
    }
    const message = isObject(record['message']) ? record['message'] : {};
    const usage = isObject(message['usage']) ? Object.keys(message['usage']) : undefined;
    ctx.drift.check(record['type'], Object.keys(record), usage);
    parseRecord(record, state, ctx, out);
  }
  return out;
}

function parseRecord(rec: Json, state: FileState, ctx: ParseContext, out: Observation[]): void {
  const timestamp = str(rec['timestamp']);
  const cwd = str(rec['cwd']);
  const folder = cwd === undefined ? undefined : folderName(cwd);
  if (folder !== undefined) state.r = folder;

  const version = str(rec['version']);
  const base: Base = (type, msg, ...key) => ({
    type,
    msg,
    occurredAt: timestamp ?? '',
    sourceKey: [...ctx.scope, str(rec['uuid']) ?? `line:${state.l}`, ...key],
    session: { sessionId: ctx.sessionId, promptId: str(rec['promptId']) ?? null },
    repoName: state.r ?? null,
    ...(version !== undefined && { harnessVersion: version }),
    ...(ctx.subagent && { subagent: ctx.subagent }),
  });
  const ownsSession = ctx.subagent === undefined || ctx.subagent.orphan === true;

  if (isTime(timestamp)) {
    state.t = timestamp;
    if (state.s === undefined && ownsSession) {
      state.s = 1;
      out.push({ ...base(EventType.SessionStart, 'session started'), data: {} });
    }
  }

  const message = isObject(rec['message']) ? rec['message'] : {};
  if (rec['type'] === 'assistant' && isTime(timestamp)) {
    const usage = tokenUsage(rec, message, state.m, ctx.scope, base);
    if (usage !== null) {
      state.m = usage.id;
      out.push(usage.observation);
    }
    if (Array.isArray(message['content'])) onAssistant(message['content'], timestamp, state.p);
  }
  if (rec['type'] === 'user' && isTime(timestamp)) {
    out.push(...onUser(rec, message['content'], timestamp, state.p, ctx.agentType, base));
  }

  if (rec['type'] === 'cost-state' && state.t !== undefined && ownsSession) {
    // Written once per process exit, so a resumed session can end more than once.
    const total = rec['totalDuration'];
    const durationS = typeof total === 'number' && total >= 0 ? total / 1000 : undefined;
    out.push({
      ...base(EventType.SessionEnd, 'session ended'),
      occurredAt: state.t,
      data: { session_summary: durationS === undefined ? {} : { duration_s: durationS } },
    });
  }
}
