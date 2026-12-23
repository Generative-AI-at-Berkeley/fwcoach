import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { Harness } from '@fwcoach/contracts';

import type {
  CollectContext,
  CollectResult,
  Cursor,
  DetectResult,
  DriftCounts,
  HarnessAdapter,
  Observation,
} from '../types.js';
import type { Logger } from '../../logger.js';
import { DriftCounter } from './drift.js';
import { CHUNK_BYTES, fingerprint, readCompleteLines } from '../lines.js';
import { FileState, freshState, parseLines } from './parser.js';

/** The layout in docs/formats/claude-code.md, checked on 2.1.332 and 2.1.336. */
const FORMAT = 'projects-jsonl';

// IDs from transcripts become path segments and log fields, so anything else is refused.
const SAFE_ID = /^[\w-]{1,128}$/;

export interface ClaudeCodeOptions {
  /** The Claude Code config folder. Defaults to ~/.claude. */
  root?: string;
  /**
   * Warned once per new drift name, and once per file per pass for skipped
   * lines and names. Never given a value from a transcript: only counts,
   * format key names, error codes and session IDs.
   */
  logger?: Pick<Logger, 'warn'>;
  /** Bytes read per step. Tests make it small to split lines and characters. */
  chunkBytes?: number;
}

/**
 * Reads Claude Code session transcripts. See docs/formats/claude-code.md for
 * the format and which fields are read.
 *
 * The cursor has one entry per transcript, keyed by its path relative to
 * `projects/`, holding the byte offset reached and the little parse state a
 * resumed read needs. It stays on this machine.
 */
export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly harness = Harness.ClaudeCode;
  private readonly projects: string;
  private readonly logger: Pick<Logger, 'warn'> | undefined;
  private readonly chunkBytes: number;
  private readonly driftCounter: DriftCounter;

  constructor(options: ClaudeCodeOptions = {}) {
    this.projects = join(options.root ?? join(homedir(), '.claude'), 'projects');
    this.logger = options.logger;
    this.chunkBytes = options.chunkBytes ?? CHUNK_BYTES;
    this.driftCounter = new DriftCounter((name) =>
      options.logger?.warn({ harness: this.harness, drift: name }, 'unknown Claude Code format'),
    );
  }

  drift(): DriftCounts {
    return this.driftCounter.snapshot();
  }

  /**
   * Installed when `projects/` exists. The layout is known when at least one
   * `<project>/<sessionId>.jsonl` is there. A folder with entries but no such
   * file is a layout we do not know, which is a warning and not a crash.
   */
  async detect(): Promise<DetectResult> {
    const projects = await readdir(this.projects, { withFileTypes: true }).catch(() => undefined);
    if (projects === undefined) return { installed: false, formats: [], warnings: [] };
    if (projects.length === 0) return { installed: true, formats: [], warnings: [] };
    for (const project of projects) {
      if (!project.isDirectory()) continue;
      const entries = await listDir(join(this.projects, project.name));
      if (entries.some((e) => e.isFile() && e.name.endsWith('.jsonl'))) {
        return { installed: true, formats: [FORMAT], warnings: [] };
      }
    }
    const warning =
      'Claude Code transcripts are not in the known layout (projects/<project>/<session>.jsonl), so none are read. Check docs/formats/claude-code.md against this Claude Code version.';
    this.logger?.warn({ harness: this.harness }, 'unknown Claude Code storage layout');
    return { installed: true, formats: [], warnings: [warning] };
  }

  async collect(ctx: CollectContext): Promise<CollectResult> {
    const observations: Observation[] = [];
    const cursor: Cursor = {};
    const limit = ctx.maxObservations ?? Infinity;
    for (const file of await this.transcripts()) {
      const previous = ctx.since?.[file.key];
      // Stopped, or read enough for this pass: the rest keep their place for the next one.
      if (ctx.signal.aborted || observations.length >= limit) {
        if (previous !== undefined) cursor[file.key] = previous;
        continue;
      }
      try {
        const state = await this.read(file, decode(previous), observations, limit);
        cursor[file.key] = JSON.stringify(state);
      } catch (error) {
        // Unreadable right now (deleted, permissions). Keep the old position and
        // retry next pass. Only the error code is logged: the message has the path.
        this.logger?.warn(
          { harness: this.harness, session: safeId(file.sessionId), code: errorCode(error) },
          'could not read a Claude Code transcript, retrying next pass',
        );
        if (previous !== undefined) cursor[file.key] = previous;
      }
    }
    return { observations, cursor };
  }

  /**
   * Reads one transcript from where the last pass stopped. Its observations
   * reach `out` only if the whole read succeeds, so a failure part way keeps
   * the old cursor without having sent half the file.
   */
  private async read(
    file: Transcript,
    saved: FileState | undefined,
    out: Observation[],
    limit: number,
  ) {
    const { size } = await stat(file.path);
    const state = await resumeFrom(file.path, saved, size);
    if (state.o === size) return state;
    // Decided on the first read and kept, so a resumed read never changes a run's session.
    if (state.o === 0 && file.orphan) state.x = 1;
    const agents = await this.agentTypes(file.project, file.sessionId);
    // A meta.json still being written: hold the file for a pass rather than
    // send its agents as unknown for good. Bounded, so a broken file cannot stall it.
    if (agents.unreadable && (state.w ?? 0) < MAX_META_WAITS) {
      state.w = (state.w ?? 0) + 1;
      return state;
    }
    // The counter stays at the max while any meta.json is unreadable. Resetting
    // it here would hold every later append for another MAX_META_WAITS passes.
    if (!agents.unreadable) delete state.w;
    const found: Observation[] = [];
    let malformed = 0;
    let unsafeNames = 0;
    for await (const chunk of readCompleteLines(file.path, state.o, this.chunkBytes)) {
      // Skipped lines still count, so line numbers match a full read.
      state.l += chunk.oversized;
      const parsed = parseLines(chunk.lines, state, {
        ...sessionOf(file, state.x === 1),
        drift: this.driftCounter,
        agentType: (agentId) => agents.types.get(agentId),
      });
      malformed += chunk.oversized + parsed.malformed;
      unsafeNames += parsed.unsafeNames;
      // A loop, not push(...parsed): a long transcript would overflow the argument limit.
      for (const observation of parsed.observations) found.push(observation);
      state.o = chunk.end;
      // The state is complete at every chunk end, so the next pass resumes here.
      if (out.length + found.length >= limit) break;
    }
    state.f = await fingerprint(file.path, state.o);
    if (malformed > 0) {
      this.logger?.warn(
        { harness: this.harness, session: safeId(file.sessionId), malformed },
        'skipped malformed Claude Code transcript lines',
      );
    }
    if (unsafeNames > 0) {
      this.logger?.warn(
        { harness: this.harness, session: safeId(file.sessionId), unsafeNames },
        'refused Claude Code tool, command, skill or agent names that are not plain names',
      );
    }
    for (const observation of found) out.push(observation);
    return state;
  }

  /**
   * Every `<project>/<sessionId>.jsonl`, and every subagent run under
   * `<project>/<sessionId>/subagents/`, sorted so output order is stable.
   */
  private async transcripts(): Promise<Transcript[]> {
    const found: Transcript[] = [];
    for (const project of await listDir(this.projects)) {
      if (!project.isDirectory()) continue;
      const dir = join(this.projects, project.name);
      const entries = await listDir(dir);
      const parents = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          const sessionId = entry.name.slice(0, -'.jsonl'.length);
          found.push({
            key: `${project.name}/${entry.name}`,
            path: join(dir, entry.name),
            project: project.name,
            sessionId,
          });
        }
        if (!entry.isDirectory()) continue;
        const runs = join(dir, entry.name, 'subagents');
        for (const run of await listDir(runs)) {
          const agentId = /^agent-(.+)\.jsonl$/.exec(run.name)?.[1];
          if (!run.isFile() || agentId === undefined) continue;
          found.push({
            key: `${project.name}/${entry.name}/subagents/${run.name}`,
            path: join(runs, run.name),
            project: project.name,
            sessionId: entry.name,
            agentId,
            orphan: !parents.has(`${entry.name}.jsonl`),
          });
        }
      }
    }
    return found.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  /**
   * agentType for every subagent run of a session, from `<sessionId>/subagents/
   * agent-<agentId>.meta.json`, so the Agent tool's input is never read. A
   * file that does not parse may be mid write, so it is tried again shortly.
   * `unreadable` says one still failed.
   */
  private async agentTypes(project: string, sessionId: string): Promise<AgentTypes> {
    const types = new Map<string, string>();
    if (!SAFE_ID.test(sessionId)) return { types, unreadable: false };
    const dir = join(this.projects, project, sessionId, 'subagents');
    let unreadable = false;
    for (const entry of await listDir(dir)) {
      const agentId = /^agent-(.+)\.meta\.json$/.exec(entry.name)?.[1];
      if (!entry.isFile() || agentId === undefined || !SAFE_ID.test(agentId)) continue;
      const meta = await readAgentType(join(dir, entry.name));
      if (meta.unreadable) unreadable = true;
      else if (meta.type !== undefined) types.set(agentId, meta.type);
    }
    return { types, unreadable };
  }
}

interface AgentTypes {
  types: Map<string, string>;
  unreadable: boolean;
}

// Tries per meta.json per pass, and passes a transcript is held for one.
const META_TRIES = 3;
const META_RETRY_MS = 50;
const MAX_META_WAITS = 5;

async function readAgentType(path: string): Promise<{ type?: string; unreadable?: true }> {
  for (let attempt = 1; ; attempt += 1) {
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch {
      // Gone or not readable: no agentType to wait for.
      return {};
    }
    try {
      const type = (JSON.parse(text) as { agentType?: unknown } | null)?.agentType;
      return typeof type === 'string' ? { type } : {};
    } catch {
      if (attempt >= META_TRIES) return { unreadable: true };
      await new Promise((resolve) => setTimeout(resolve, META_RETRY_MS));
    }
  }
}

interface Transcript {
  key: string;
  path: string;
  project: string;
  /** The parent session: the file name, or the folder a subagent run sits in. */
  sessionId: string;
  agentId?: string;
  /** A subagent run with no parent transcript next to it. */
  orphan?: boolean;
}

/**
 * Which session a file's events belong to (ADR 0003). A subagent's events
 * roll into the parent's session. An orphan is its own session, named after
 * the parent ID it claims and its run, so it is never merged into the parent.
 */
function sessionOf(file: Transcript, orphan: boolean) {
  if (file.agentId === undefined) return { sessionId: file.sessionId, scope: [file.sessionId] };
  const scope = [file.sessionId, file.agentId];
  return orphan
    ? {
        sessionId: `${file.sessionId}:agent-${file.agentId}`,
        scope,
        subagent: { subagentId: file.agentId, orphan: true as const },
      }
    : {
        sessionId: file.sessionId,
        scope,
        subagent: { parentSessionId: file.sessionId, subagentId: file.agentId },
      };
}

/**
 * The saved state, or a fresh one when the file was replaced. A file shorter
 * than the offset, or one whose first bytes changed, is not the file the
 * cursor was saved for, so it is read again from the top. Event IDs are
 * stable, so anything re-sent is de-duplicated upstream.
 */
async function resumeFrom(path: string, saved: FileState | undefined, size: number) {
  if (saved === undefined || saved.o > size) return freshState();
  if (saved.o === 0) return saved;
  return (await fingerprint(path, saved.o)) === saved.f ? saved : freshState();
}

function safeId(id: string): string | undefined {
  return SAFE_ID.test(id) ? id : undefined;
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : error instanceof Error ? error.name : 'unknown';
}

async function listDir(path: string) {
  return readdir(path, { withFileTypes: true }).catch(() => []);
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
