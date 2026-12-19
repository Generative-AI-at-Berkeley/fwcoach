import { EventType, SessionKind } from '@fwcoach/contracts';
import { z } from 'zod';

import type { Observation } from '../types.js';
import type { DriftCounter } from './drift.js';
import { type AgentLookup, type Base, code, isObject, isTime, type Json, str } from './record.js';
import { onApiErrorReply, onSystem } from './system.js';
import { tokenUsage } from './tokens.js';
import { onAssistant, onUser } from './tools.js';
import { RecordType } from './record-type.js';
import { BACKGROUND_SESSION_KIND, UNRECORDED_PROVIDER } from './values.js';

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
  /** Hash of the file's first bytes, to notice a replaced file. See `fingerprint`. */
  f: z.string(),
  /** startTime of the last process exit turned into sessionEnd. */
  e: z.number().optional(),
  /** Passes this file was held because a subagent's meta.json did not parse yet. */
  w: z.number().int().positive().optional(),
  /** Tool calls still waiting for a result: id to [tool name, timestamp]. */
  p: z.record(z.string(), z.tuple([z.string(), z.string()])),
  /** The last response counted for tokens. */
  m: z.string().optional(),
  /** Set when this subagent file had no parent transcript on its first read. */
  x: z.literal(1).optional(),
  /** API provider from the last api-request-route record, for the responses after it. */
  a: z.string().optional(),
});
export type FileState = z.infer<typeof FileState>;

export const freshState = (): FileState => ({ o: 0, l: 0, f: '', p: {} });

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

export interface Parsed {
  observations: Observation[];
  /** Complete lines that were not a JSON object. Counted so format drift is visible. */
  malformed: number;
  /** Names refused because they did not look like a name, for example a path. */
  unsafeNames: number;
}

/**
 * Turns transcript lines into observations, updating `state` as it goes.
 * Reads only the fields listed in docs/formats/claude-code.md. Text, tool
 * inputs and tool output are never touched. A trailing `\r` (CRLF) is JSON
 * whitespace, so it needs no handling.
 */
export function parseLines(lines: readonly string[], state: FileState, ctx: ParseContext): Parsed {
  const observations: Observation[] = [];
  let malformed = 0;
  let unsafeNames = 0;
  const unsafe = () => {
    unsafeNames += 1;
  };
  for (const line of lines) {
    state.l += 1;
    if (line.trim() === '') continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      malformed += 1;
      ctx.drift.unparsable();
      continue;
    }
    if (!isObject(record)) {
      malformed += 1;
      ctx.drift.unparsable();
      continue;
    }
    const message = isObject(record['message']) ? record['message'] : {};
    const usage = isObject(message['usage']) ? Object.keys(message['usage']) : undefined;
    ctx.drift.check(record['type'], Object.keys(record), usage);
    parseRecord(record, state, ctx, observations, unsafe);
  }
  return { observations, malformed, unsafeNames };
}

function parseRecord(
  rec: Json,
  state: FileState,
  ctx: ParseContext,
  out: Observation[],
  onUnsafeName: () => void,
): void {
  const timestamp = str(rec['timestamp']);
  const cwd = str(rec['cwd']);
  const folder = cwd === undefined ? undefined : folderName(cwd);
  if (folder !== undefined) state.r = folder;

  const version = str(rec['version']);
  const background = rec['sessionKind'] === BACKGROUND_SESSION_KIND;
  const base: Base = (type, msg, ...key) => ({
    type,
    msg,
    occurredAt: timestamp ?? '',
    sourceKey: [...ctx.scope, str(rec['uuid']) ?? `line:${state.l}`, ...key],
    session: { sessionId: ctx.sessionId, promptId: str(rec['promptId']) ?? null },
    repoName: state.r ?? null,
    ...(version !== undefined && { harnessVersion: version }),
    ...(ctx.subagent && { subagent: ctx.subagent }),
    ...(background && { sessionKind: SessionKind.Background }),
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
  if (rec['type'] === RecordType.Assistant && isTime(timestamp)) {
    const usage = tokenUsage(rec, message, state.m, ctx.scope, base);
    if (usage !== null) {
      state.m = usage.id;
      out.push({
        ...usage.observation,
        ...(state.a !== undefined && { apiProvider: state.a }),
      });
    }
    const apiError = onApiErrorReply(rec, base);
    if (apiError !== null) out.push(apiError);
    if (Array.isArray(message['content'])) onAssistant(message['content'], timestamp, state.p);
  }
  if (rec['type'] === RecordType.System && isTime(timestamp)) {
    const event = onSystem(rec, base);
    if (event !== null) out.push(event);
  }
  if (rec['type'] === RecordType.ApiRequestRoute) {
    // Written again whenever the route is set, so the latest one applies.
    const provider = code(rec['provider']);
    if (provider === undefined || provider === UNRECORDED_PROVIDER) delete state.a;
    else state.a = provider;
  }
  if (rec['type'] === RecordType.User && isTime(timestamp)) {
    out.push(
      ...onUser(rec, message['content'], timestamp, state.p, ctx.agentType, base, onUnsafeName),
    );
  }

  // The process that made these calls has exited, so their results never come.
  if (rec['type'] === RecordType.CostState) state.p = {};

  if (rec['type'] === RecordType.CostState && state.t !== undefined && ownsSession) {
    // A process exit record. A resumed session has one per process, and one
    // process can write it twice. startTime names the process, so the event is
    // keyed on it and a repeat is skipped.
    const startTime = typeof rec['startTime'] === 'number' ? rec['startTime'] : undefined;
    if (startTime !== undefined && startTime === state.e) return;
    const total = rec['totalDuration'];
    const durationS = typeof total === 'number' && total >= 0 ? total / 1000 : undefined;
    out.push({
      ...base(EventType.SessionEnd, 'session ended'),
      ...(startTime !== undefined && { sourceKey: [...ctx.scope, `exit:${startTime}`] }),
      occurredAt: state.t,
      data: { session_summary: durationS === undefined ? {} : { duration_s: durationS } },
    });
    if (startTime !== undefined) state.e = startTime;
  }
}
