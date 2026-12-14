import { EventType } from '@fwcoach/contracts';
import { z } from 'zod';

import type { Observation } from '../types.js';
import { RecordType } from './record-type.js';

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
});
export type FileState = z.infer<typeof FileState>;

export const freshState = (): FileState => ({ o: 0, l: 0, f: '' });

export interface ParseContext {
  sessionId: string;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const isTime = (v: string | undefined): v is string =>
  v !== undefined && !Number.isNaN(Date.parse(v));

/** Last path segment of a working directory, for either separator. */
function folderName(cwd: string): string | undefined {
  return cwd.split(/[\\/]/).findLast((part) => part.length > 0);
}

/** Builds the shared part of an observation for one record. */
type Base = (
  type: Observation['type'],
  msg: string,
  ...key: (string | number)[]
) => Omit<Observation, 'data'>;

export interface Parsed {
  observations: Observation[];
  /** Complete lines that were not a JSON object. Counted so format drift is visible. */
  malformed: number;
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
  for (const line of lines) {
    state.l += 1;
    if (line.trim() === '') continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      malformed += 1;
      continue;
    }
    if (!isObject(record)) {
      malformed += 1;
      continue;
    }
    parseRecord(record, state, ctx, observations);
  }
  return { observations, malformed };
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
    sourceKey: [ctx.sessionId, str(rec['uuid']) ?? `line:${state.l}`, ...key],
    session: { sessionId: ctx.sessionId, promptId: str(rec['promptId']) ?? null },
    repoName: state.r ?? null,
    ...(version !== undefined && { harnessVersion: version }),
  });

  if (isTime(timestamp)) {
    state.t = timestamp;
    if (state.s === undefined) {
      state.s = 1;
      out.push({ ...base(EventType.SessionStart, 'session started'), data: {} });
    }
  }

  if (rec['type'] === RecordType.CostState && state.t !== undefined) {
    // A process exit record. A resumed session has one per process, and one
    // process can write it twice. startTime names the process, so the event is
    // keyed on it and a repeat is skipped.
    const startTime = typeof rec['startTime'] === 'number' ? rec['startTime'] : undefined;
    if (startTime !== undefined && startTime === state.e) return;
    const total = rec['totalDuration'];
    const durationS = typeof total === 'number' && total >= 0 ? total / 1000 : undefined;
    out.push({
      ...base(EventType.SessionEnd, 'session ended'),
      ...(startTime !== undefined && { sourceKey: [ctx.sessionId, `exit:${startTime}`] }),
      occurredAt: state.t,
      data: { session_summary: durationS === undefined ? {} : { duration_s: durationS } },
    });
    if (startTime !== undefined) state.e = startTime;
  }
}
