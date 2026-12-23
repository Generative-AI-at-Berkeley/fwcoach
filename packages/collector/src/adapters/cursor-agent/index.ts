import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { EventType, Harness } from '@fwcoach/contracts';
import { z } from 'zod';

import type { Logger } from '../../logger.js';
import { defaultCursorUserDir } from '../cursor/index.js';
import { StateDb } from '../cursor/store.js';
import { KeyPrefix } from '../cursor/values.js';
import { CHUNK_BYTES, fingerprint, readCompleteLines } from '../lines.js';
import type {
  CollectContext,
  CollectResult,
  Cursor,
  DetectResult,
  HarnessAdapter,
  Observation,
} from '../types.js';
import { type Base, parseLines } from './parser.js';

/** The layout in docs/formats/cursor.md. Not yet checked against a live install. */
const FORMAT = 'agent-transcripts-jsonl';

const TRANSCRIPTS = 'agent-transcripts';
const SUBAGENTS = 'subagents';
const EXTENSION = '.jsonl';

// IDs from file names become session IDs and log fields, so anything else is refused.
const SAFE_ID = /^[\w-]{1,128}$/;

export interface CursorAgentOptions {
  /** Cursor's dot folder. Defaults to ~/.cursor. */
  root?: string;
  /** The Cursor IDE's user folder, to tell its transcripts apart. Defaults to the platform's. */
  ideUserDir?: string;
  /** Given counts, error codes and session IDs. Never a line, a path or a project name. */
  logger?: Pick<Logger, 'warn'>;
  /** Bytes read per step. Tests make it small. */
  chunkBytes?: number;
}

/**
 * Where a transcript was read to: byte offset, lines consumed, and a hash of
 * its first bytes to notice a replaced file. `x` is 1 for a subagent run
 * whose parent was missing on the first read. It is decided once and kept, so
 * a run never changes session part way.
 */
const FileState = z.object({
  o: z.number().int().nonnegative(),
  l: z.number().int().nonnegative(),
  f: z.string(),
  x: z.literal(1).optional(),
});
type FileState = z.infer<typeof FileState>;

interface Transcript {
  /** Cursor key: the path relative to `projects/`. Stays on this machine. */
  key: string;
  path: string;
  /** The session: the file name, or the folder a subagent run sits in. */
  sessionId: string;
  subagentId?: string;
  /** A subagent run with no parent transcript in either layout. */
  orphan?: boolean;
}

/**
 * Reads Cursor Agent (the CLI) transcripts under
 * `~/.cursor/projects/<project>/agent-transcripts/`. A separate harness from
 * the Cursor IDE (spec 6.2). See docs/formats/cursor.md for the format, and
 * for what in it still needs checking against a live install.
 *
 * The cursor has one entry per transcript holding the byte offset reached.
 */
export class CursorAgentAdapter implements HarnessAdapter {
  readonly harness = Harness.CursorAgent;
  private readonly projects: string;
  private readonly ideDbPath: string;
  private readonly logger: Pick<Logger, 'warn'> | undefined;
  private readonly chunkBytes: number;

  constructor(options: CursorAgentOptions = {}) {
    this.projects = join(options.root ?? join(homedir(), '.cursor'), 'projects');
    this.ideDbPath = join(
      options.ideUserDir ?? defaultCursorUserDir(),
      'globalStorage',
      'state.vscdb',
    );
    this.logger = options.logger;
    this.chunkBytes = options.chunkBytes ?? CHUNK_BYTES;
  }

  /**
   * Installed when some project has an `agent-transcripts` folder. The Cursor
   * IDE creates `projects/` too, so that folder alone says nothing. A
   * transcripts folder with entries but no `.jsonl` in either known layout is
   * a format we do not know, which is a warning and not a crash.
   */
  async detect(): Promise<DetectResult> {
    const known: Transcript[] = [];
    let unknownEntries = 0;
    for (const project of await listDir(this.projects)) {
      if (!project.isDirectory()) continue;
      const entries = await listDir(join(this.projects, project.name, TRANSCRIPTS));
      if (entries.length === 0) continue;
      const found = await this.transcriptsOf(project.name);
      if (found.length > 0) known.push(...found);
      else unknownEntries += entries.length;
    }
    // Transcripts the IDE wrote say nothing about the CLI being installed.
    const owned = this.ideOwned(known) ?? new Set();
    if (known.some((file) => !owned.has(file.key))) {
      return { installed: true, formats: [FORMAT], warnings: [] };
    }
    if (unknownEntries === 0) return { installed: false, formats: [], warnings: [] };
    this.logger?.warn(
      { harness: this.harness, entries: unknownEntries },
      'unknown Cursor Agent storage layout',
    );
    return {
      installed: true,
      formats: [],
      warnings: [
        'Cursor Agent transcripts are not in a known layout (agent-transcripts/<session>.jsonl or agent-transcripts/<session>/<session>.jsonl), so none are read. Check docs/formats/cursor.md against this Cursor Agent version.',
      ],
    };
  }

  async collect(ctx: CollectContext): Promise<CollectResult> {
    const files: Transcript[] = [];
    for (const project of await listDir(this.projects)) {
      if (project.isDirectory()) files.push(...(await this.transcriptsOf(project.name)));
    }
    const owned = this.ideOwned(files);
    // Without the IDE's list a transcript could be sent under the wrong
    // harness, and that cannot be taken back. So wait for the next pass.
    if (owned === undefined) return { observations: [], cursor: ctx.since ?? {} };

    const observations: Observation[] = [];
    const cursor: Cursor = {};
    for (const file of files) {
      if (owned.has(file.key)) continue;
      const previous = ctx.since?.[file.key];
      if (ctx.signal.aborted) {
        if (previous !== undefined) cursor[file.key] = previous;
        continue;
      }
      try {
        const state = await this.read(file, decode(previous), observations);
        cursor[file.key] = JSON.stringify(state);
      } catch (error) {
        // Unreadable right now (deleted, permissions). Keep the old position
        // and retry next pass. Only the error code is logged: the message has the path.
        this.logger?.warn(
          { harness: this.harness, session: file.sessionId, code: errorCode(error) },
          'could not read a Cursor Agent transcript, retrying next pass',
        );
        if (previous !== undefined) cursor[file.key] = previous;
      }
    }
    return { observations, cursor };
  }

  /**
   * Keys of the transcripts the Cursor IDE wrote for its own sessions
   * (docs/formats/cursor.md, "Sessions and subagents"). The IDE names them
   * by composer ID, so a session or subagent ID with a `composerData` row is
   * the IDE's, and the Cursor adapter already reports it. Undefined when the
   * IDE database is there but cannot be read this pass.
   */
  private ideOwned(files: readonly Transcript[]): Set<string> | undefined {
    const owned = new Set<string>();
    if (files.length === 0 || !existsSync(this.ideDbPath)) return owned;
    let db: StateDb | undefined;
    try {
      db = StateDb.open(this.ideDbPath);
      // A layout the IDE adapter cannot read either: nothing is reported twice.
      if (!db.hasSessionTable()) return owned;
      const isIde = (id: string) => db?.rowidOf(`${KeyPrefix.Composer}${id}`) !== undefined;
      for (const file of files) {
        if (isIde(file.sessionId) || (file.subagentId !== undefined && isIde(file.subagentId))) {
          owned.add(file.key);
        }
      }
      return owned;
    } catch (error) {
      this.logger?.warn(
        { harness: this.harness, code: errorCode(error) },
        'could not read the Cursor IDE database to tell its transcripts apart, retrying next pass',
      );
      return undefined;
    } finally {
      db?.close();
    }
  }

  /**
   * Reads one transcript from where the last pass stopped. Its observations
   * reach `out` only if the whole read succeeds.
   */
  private async read(file: Transcript, saved: FileState | undefined, out: Observation[]) {
    const info = await stat(file.path);
    const state = await resumeFrom(file.path, saved, info.size);
    if (state.o === info.size) return state;
    if (state.o === 0 && file.orphan === true) state.x = 1;
    const base = baseOf(file, state.x === 1, info.mtime.toISOString());
    const found: Observation[] = [];
    if (state.o === 0 && (file.subagentId === undefined || state.x === 1)) {
      found.push(sessionStart(base, info));
    }
    let malformed = 0;
    for await (const chunk of readCompleteLines(file.path, state.o, this.chunkBytes)) {
      // Skipped lines still count, so line numbers match a full read.
      state.l += chunk.oversized;
      const parsed = parseLines(chunk.lines, state.l + 1, base);
      state.l += chunk.lines.length;
      malformed += chunk.oversized + parsed.malformed;
      // A loop, not push(...parsed): a long transcript would overflow the argument limit.
      for (const observation of parsed.observations) found.push(observation);
      state.o = chunk.end;
    }
    // Nothing complete yet: leave the offset at 0 so the session start is sent with the first line.
    if (state.o === 0) return state;
    state.f = await fingerprint(file.path, state.o);
    if (malformed > 0) {
      this.logger?.warn(
        { harness: this.harness, session: file.sessionId, malformed },
        'skipped malformed Cursor Agent transcript lines',
      );
    }
    for (const observation of found) out.push(observation);
    return state;
  }

  /**
   * Every transcript of one project, in both layouts, sorted so output order
   * is stable. `<project>` is a lossy encoding of the workspace path, so it
   * is used to find files and for nothing else.
   */
  private async transcriptsOf(project: string): Promise<Transcript[]> {
    const dir = join(this.projects, project, TRANSCRIPTS);
    const entries = await listDir(dir);
    const flat = new Set(
      entries.filter((e) => e.isFile() && e.name.endsWith(EXTENSION)).map((e) => idOf(e.name)),
    );
    const found: Transcript[] = [];
    const add = (transcript: Omit<Transcript, 'key'> & { relative: string }) => {
      const { relative, ...rest } = transcript;
      found.push({ key: `${project}/${relative}`, ...rest });
    };
    for (const sessionId of flat) {
      if (!SAFE_ID.test(sessionId)) continue;
      const name = `${sessionId}${EXTENSION}`;
      add({ relative: name, path: join(dir, name), sessionId });
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !SAFE_ID.test(entry.name)) continue;
      const sessionId = entry.name;
      const inner = await listDir(join(dir, sessionId));
      const nested = `${sessionId}${EXTENSION}`;
      const hasNested = inner.some((e) => e.isFile() && e.name === nested);
      // The same session in both layouts would be sent twice. The flat file wins.
      if (hasNested && !flat.has(sessionId)) {
        add({ relative: `${sessionId}/${nested}`, path: join(dir, sessionId, nested), sessionId });
      }
      for (const run of await listDir(join(dir, sessionId, SUBAGENTS))) {
        const subagentId = run.name.endsWith(EXTENSION) ? idOf(run.name) : undefined;
        if (!run.isFile() || subagentId === undefined || !SAFE_ID.test(subagentId)) continue;
        add({
          relative: `${sessionId}/${SUBAGENTS}/${run.name}`,
          path: join(dir, sessionId, SUBAGENTS, run.name),
          sessionId,
          subagentId,
          orphan: !hasNested && !flat.has(sessionId),
        });
      }
    }
    return found.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }
}

const idOf = (fileName: string) => fileName.slice(0, -EXTENSION.length);

/**
 * Which session a file's events belong to (ADR 0003). A subagent's events
 * roll into the parent's session. An orphan is its own session, named after
 * the parent ID it claims and its run, so it is never merged into the parent.
 */
function baseOf(file: Transcript, orphan: boolean, fallbackTime: string): Base {
  if (file.subagentId === undefined) {
    return { session: { sessionId: file.sessionId }, scope: [file.sessionId], fallbackTime };
  }
  const scope = [file.sessionId, file.subagentId];
  return orphan
    ? {
        session: { sessionId: `${file.sessionId}:agent-${file.subagentId}` },
        subagent: { subagentId: file.subagentId, orphan: true },
        scope,
        fallbackTime,
      }
    : {
        session: { sessionId: file.sessionId },
        subagent: { parentSessionId: file.sessionId, subagentId: file.subagentId },
        scope,
        fallbackTime,
      };
}

/**
 * The transcript has no timestamps, so the session start is the file's
 * creation time. Some file systems do not record one and report 0 or a time
 * after the last write. Then the last write is the closest fact there is.
 */
function sessionStart(base: Base, info: { birthtimeMs: number; mtimeMs: number }): Observation {
  const born = info.birthtimeMs > 0 && info.birthtimeMs <= info.mtimeMs;
  return {
    session: base.session,
    ...(base.subagent && { subagent: base.subagent }),
    type: EventType.SessionStart,
    occurredAt: new Date(born ? info.birthtimeMs : info.mtimeMs).toISOString(),
    sourceKey: base.scope,
    msg: 'session started',
    data: {},
  };
}

/**
 * The saved state, or a fresh one when the file was replaced: shorter than
 * the offset, or a different start. Event IDs are stable, so anything re-sent
 * is de-duplicated upstream.
 */
async function resumeFrom(path: string, saved: FileState | undefined, size: number) {
  const fresh = (): FileState => ({ o: 0, l: 0, f: '' });
  if (saved === undefined || saved.o > size) return fresh();
  if (saved.o === 0) return saved;
  return (await fingerprint(path, saved.o)) === saved.f ? saved : fresh();
}

function decode(value: string | number | undefined): FileState | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed = FileState.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : error instanceof Error ? error.name : 'unknown';
}

async function listDir(path: string) {
  return readdir(path, { withFileTypes: true }).catch(() => []);
}
