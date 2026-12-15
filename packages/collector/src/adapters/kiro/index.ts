import { open, readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import { EventType, Harness } from '@fwcoach/contracts';

import type { Logger } from '../../logger.js';
import { readCompleteLines } from '../lines.js';
import type {
  CollectContext,
  CollectResult,
  Cursor,
  DetectResult,
  DriftCounts,
  HarnessAdapter,
  Observation,
} from '../types.js';
import type { FormatDrift } from '../drift.js';
import {
  kiroDrift,
  parseSubExecution,
  parseTurns,
  SUB_EXECUTION_ID,
  type SessionFacts,
} from './parser.js';

/**
 * The IDE layout in docs/formats/kiro.md, checked on Kiro 1.6.8:
 * `sessions/<bucket>/sess_<uuid>/{session.json,messages.jsonl}`.
 */
export const KIRO_DIR_FORMAT = 'kiro-sessions-v1';
/** The schemaVersion of session.json we documented. Others still parse, with a warning. */
const KNOWN_SESSION_SCHEMA = '1.0.0';

// Folder names become cursor keys and path segments, so anything else is skipped.
const SAFE_NAME = /^[\w-]{1,128}$/;

export interface KiroOptions {
  /** Kiro's data folder. Defaults to ~/.kiro. */
  root?: string;
  /** Warned once per new drift name. Never given a value from a session. */
  logger?: Pick<Logger, 'warn'>;
}

/**
 * What the cursor keeps per session: the byte offset after the last whole
 * turn, whether sessionStart went out, and the id of the file's first line.
 * The id tells a rewritten messages.jsonl (Kiro may compact it) from the file
 * we read before, even when the new one is the same size or bigger.
 */
interface SessionState {
  o: number;
  s: 0 | 1;
  f?: string;
}

/** Enough to hold any first line we have seen. A longer one is treated as unknown. */
const FIRST_LINE_BYTES = 64 * 1024;

/**
 * Reads Kiro sessions. See docs/formats/kiro.md for the layout and which
 * fields are read. Read only: Kiro's lock and lease files are never opened.
 *
 * The cursor has one entry per session, keyed `<bucket>/<session folder>`.
 * It stays on this machine.
 */
export class KiroAdapter implements HarnessAdapter {
  readonly harness = Harness.Kiro;
  private readonly sessions: string;
  private readonly driftCounter: FormatDrift;
  private readonly logger: Pick<Logger, 'warn'> | undefined;

  constructor(options: KiroOptions = {}) {
    this.sessions = join(options.root ?? join(homedir(), '.kiro'), 'sessions');
    this.logger = options.logger;
    this.driftCounter = kiroDrift((name) =>
      options.logger?.warn({ harness: this.harness, drift: name }, 'unknown Kiro format'),
    );
  }

  drift(): DriftCounts {
    return this.driftCounter.snapshot();
  }

  async detect(): Promise<DetectResult> {
    if (!(await isDir(this.sessions))) return { installed: false, formats: [], warnings: [] };
    const formats = new Set<string>();
    const warnings: string[] = [];
    for (const session of await this.sessionDirs()) {
      formats.add(KIRO_DIR_FORMAT);
      const schema = (await readSessionJson(session.path))?.['schemaVersion'];
      if (typeof schema === 'string' && schema !== KNOWN_SESSION_SCHEMA) {
        warnings.push(
          `Kiro session.json schemaVersion ${schema} differs from the documented ${KNOWN_SESSION_SCHEMA}. Parsing anyway.`,
        );
        break;
      }
    }
    // The CLI's three-file layout from the spec. Not verified on a real install yet.
    if (await isDir(join(this.sessions, 'cli'))) {
      warnings.push(
        'Kiro CLI sessions found. Not collected yet: the CLI layout is not verified (docs/formats/kiro.md).',
      );
    }
    return { installed: true, formats: [...formats], warnings: [...new Set(warnings)] };
  }

  async collect(ctx: CollectContext): Promise<CollectResult> {
    const observations: Observation[] = [];
    const cursor: Cursor = {};
    for (const session of await this.sessionDirs()) {
      const previous = ctx.since?.[session.key];
      if (ctx.signal.aborted) {
        if (previous !== undefined) cursor[session.key] = previous;
        continue;
      }
      try {
        const state = await this.read(session, decode(previous), observations);
        cursor[session.key] = JSON.stringify(state);
      } catch (error) {
        // Unreadable right now (deleted, mid-rewrite, permissions). Keep the
        // old position and retry. Only the error's code is logged, never a path.
        this.logger?.warn(
          { harness: this.harness, error: errorCode(error) },
          'Kiro session skipped',
        );
        if (previous !== undefined) cursor[session.key] = previous;
      }
    }
    return { observations, cursor };
  }

  private async read(session: SessionDir, saved: SessionState | undefined, out: Observation[]) {
    const meta = await readSessionJson(session.path);
    // session.json is rewritten in place. A half-written copy fails to parse, so retry next pass.
    if (meta === null) throw new Error('session.json not readable yet');
    const facts: SessionFacts = {
      sessionId: session.sessionId,
      repoName: repoNameOf(meta['workspacePaths']),
      model: typeof meta['modelId'] === 'string' ? meta['modelId'] : null,
    };

    const messages = join(session.path, 'messages.jsonl');
    const size = await stat(messages).then(
      (s) => s.size,
      () => 0,
    );
    // A file shorter than our offset, or one that starts with a different line,
    // was replaced, so read it again from the start. Event IDs are stable, so
    // anything re-sent is de-duplicated upstream.
    const first = size === 0 ? undefined : await firstLineId(messages);
    const replaced =
      saved !== undefined && (saved.o > size || (saved.f !== undefined && saved.f !== first));
    const state: SessionState =
      saved !== undefined && !replaced ? { ...saved } : { o: 0, s: saved?.s ?? 0 };
    if (first !== undefined) state.f = first;
    else delete state.f;

    const createdAt = meta['createdAt'];
    if (state.s === 0 && typeof createdAt === 'string') {
      out.push({
        type: EventType.SessionStart,
        occurredAt: createdAt,
        sourceKey: [facts.sessionId, 'sessionStart'],
        msg: 'session started',
        session: { sessionId: facts.sessionId },
        model: { name: facts.model },
        repoName: facts.repoName,
        data: {},
      });
      state.s = 1;
    }

    if (size === 0 || state.o === size) return state;
    // Kiro sessions are small, so the whole unread tail is gathered before
    // parsing: a turn can span a chunk boundary.
    const lines: string[] = [];
    const ends: number[] = [];
    for await (const chunk of readCompleteLines(messages, state.o)) {
      // A line's end offset, counted back from the chunk's end. Exact even when
      // oversized lines were skipped before it.
      const chunkEnds: number[] = [];
      let pos = chunk.end;
      for (let i = chunk.lines.length - 1; i >= 0; i -= 1) {
        chunkEnds[i] = pos;
        pos -= Buffer.byteLength(chunk.lines[i] ?? '', 'utf8') + 1;
      }
      if (chunk.oversized > 0) this.driftCounter.unparsable(chunk.oversized);
      lines.push(...chunk.lines);
      ends.push(...chunkEnds);
    }
    const { observations, consumed, completedSubExecutions } = parseTurns(
      lines,
      facts,
      this.driftCounter,
    );
    // Read every finished sub-execution before emitting anything, so a read
    // error retries the whole batch instead of sending half of it.
    for (const subId of completedSubExecutions) {
      observations.push(...(await this.readSubExecution(session.path, subId, facts)));
    }
    for (const observation of observations) out.push(observation);
    // Advance only past whole turns.
    const end = consumed > 0 ? ends[consumed - 1] : undefined;
    if (end !== undefined) state.o = end;
    return state;
  }

  /**
   * One finished `sub-executions/<id>.jsonl`, read whole. It is read when the
   * parent turn that completed it is consumed, so it is read once. A re-read
   * after messages.jsonl is replaced gives the same event IDs.
   */
  private async readSubExecution(
    sessionPath: string,
    subId: string,
    facts: SessionFacts,
  ): Promise<Observation[]> {
    if (!SUB_EXECUTION_ID.test(subId)) return [];
    const file = join(sessionPath, 'sub-executions', `${subId}.jsonl`);
    if (!(await isFile(file))) {
      // The parent says the run finished but left no file. Counted, not fatal.
      this.driftCounter.unknownValue('sub_agent_complete', 'file');
      return [];
    }
    const lines: string[] = [];
    for await (const chunk of readCompleteLines(file, 0)) {
      if (chunk.oversized > 0) this.driftCounter.unparsable(chunk.oversized);
      lines.push(...chunk.lines);
    }
    return parseSubExecution(lines, facts, subId, this.driftCounter);
  }

  /** Every `<bucket>/sess_*` folder that has a session.json, sorted so output order is stable. */
  private async sessionDirs(): Promise<SessionDir[]> {
    const found: SessionDir[] = [];
    for (const bucket of await listDir(this.sessions)) {
      if (!bucket.isDirectory() || bucket.name === 'cli' || !SAFE_NAME.test(bucket.name)) continue;
      const dir = join(this.sessions, bucket.name);
      for (const entry of await listDir(dir)) {
        if (
          !entry.isDirectory() ||
          !entry.name.startsWith('sess_') ||
          !SAFE_NAME.test(entry.name)
        ) {
          continue;
        }
        found.push({
          key: `${bucket.name}/${entry.name}`,
          path: join(dir, entry.name),
          sessionId: entry.name,
        });
      }
    }
    return found.sort((a, b) => a.key.localeCompare(b.key));
  }
}

interface SessionDir {
  key: string;
  path: string;
  sessionId: string;
}

async function readSessionJson(dir: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dir, 'session.json'), 'utf8'));
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Folder name of the first workspace. The full path never leaves this function. */
function repoNameOf(paths: unknown): string | null {
  const first: unknown = Array.isArray(paths) ? paths[0] : undefined;
  if (typeof first !== 'string') return null;
  const name = basename(first.replace(/[\\/]+$/, '').replace(/\\/g, '/'));
  return name === '' ? null : name;
}

function decode(value: string | number | undefined): SessionState | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed = JSON.parse(value) as Partial<SessionState>;
    if (typeof parsed.o !== 'number' || parsed.o < 0) return undefined;
    const state: SessionState = { o: parsed.o, s: parsed.s === 1 ? 1 : 0 };
    if (typeof parsed.f === 'string') state.f = parsed.f;
    return state;
  } catch {
    return undefined;
  }
}

/** The `id` of the first complete line, or undefined if there is none yet. */
async function firstLineId(path: string): Promise<string | undefined> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(FIRST_LINE_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, FIRST_LINE_BYTES, 0);
    const end = buffer.subarray(0, bytesRead).indexOf(0x0a);
    if (end === -1) return undefined;
    const parsed: unknown = JSON.parse(buffer.subarray(0, end).toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const id = (parsed as Record<string, unknown>)['id'];
    return typeof id === 'string' ? id : undefined;
  } catch {
    // A first line that is not JSON has no id to compare. The parser counts it.
    return undefined;
  } finally {
    await handle.close();
  }
}

/** The error's code (ENOENT, EACCES) or class name. Never its message, which can hold a path. */
function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const value: unknown = error.code;
    if (typeof value === 'string') return value;
  }
  return error instanceof Error ? error.name : 'unknown';
}

async function isDir(path: string): Promise<boolean> {
  return stat(path).then(
    (s) => s.isDirectory(),
    () => false,
  );
}

/**
 * Whether the path is a file. Only a missing path is `false`. Any other error
 * (EACCES, EIO) is thrown, so the session keeps its cursor and the turn that
 * names this file is read again on the next pass instead of being lost.
 */
async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

async function listDir(path: string) {
  return readdir(path, { withFileTypes: true }).catch(() => []);
}
