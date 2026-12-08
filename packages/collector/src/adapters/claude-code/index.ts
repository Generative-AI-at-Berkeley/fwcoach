import { readFileSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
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
import { readCompleteLines } from '../lines.js';
import { FileState, freshState, parseLines } from './parser.js';

/** The layout in docs/formats/claude-code.md, checked on 2.1.332 and 2.1.336. */
const FORMAT = 'projects-jsonl';

// IDs from transcripts become path segments, so anything else is refused.
const SAFE_ID = /^[\w-]{1,128}$/;

export interface ClaudeCodeOptions {
  /** The Claude Code config folder. Defaults to ~/.claude. */
  root?: string;
  /** Warned once per new drift name. Never given a value from a transcript. */
  logger?: Pick<Logger, 'warn'>;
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
  private readonly driftCounter: DriftCounter;

  constructor(options: ClaudeCodeOptions = {}) {
    this.projects = join(options.root ?? join(homedir(), '.claude'), 'projects');
    this.driftCounter = new DriftCounter((name) =>
      options.logger?.warn({ harness: this.harness, drift: name }, 'unknown Claude Code format'),
    );
  }

  drift(): DriftCounts {
    return this.driftCounter.snapshot();
  }

  async detect(): Promise<DetectResult> {
    const found = await stat(this.projects).then(
      (s) => s.isDirectory(),
      () => false,
    );
    return { installed: found, formats: found ? [FORMAT] : [], warnings: [] };
  }

  async collect(ctx: CollectContext): Promise<CollectResult> {
    const observations: Observation[] = [];
    const cursor: Cursor = {};
    for (const file of await this.transcripts()) {
      const previous = ctx.since?.[file.key];
      if (ctx.signal.aborted) {
        if (previous !== undefined) cursor[file.key] = previous;
        continue;
      }
      try {
        const state = await this.read(file, decode(previous), observations);
        cursor[file.key] = JSON.stringify(state);
      } catch {
        // Unreadable right now (deleted, permissions). Keep the old position and retry next pass.
        if (previous !== undefined) cursor[file.key] = previous;
      }
    }
    return { observations, cursor };
  }

  private async read(file: Transcript, saved: FileState | undefined, out: Observation[]) {
    const { size } = await stat(file.path);
    // A file shorter than our offset was replaced, so start it again.
    // Event IDs are stable, so anything re-sent is de-duplicated upstream.
    const state = saved !== undefined && saved.o <= size ? saved : freshState();
    if (state.o === size) return state;
    // Decided on the first read and kept, so a resumed read never changes a run's session.
    if (state.o === 0 && file.orphan) state.x = 1;
    const { lines, end } = await readCompleteLines(file.path, state.o);
    const parsed = parseLines(lines, state, {
      ...sessionOf(file, state.x === 1),
      drift: this.driftCounter,
      agentType: (agentId) => this.agentType(file.project, file.sessionId, agentId),
    });
    // A loop, not push(...parsed): a long transcript would overflow the argument limit.
    for (const observation of parsed) out.push(observation);
    state.o = end;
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

  private agentType(project: string, sessionId: string, agentId: string): string | undefined {
    if (!SAFE_ID.test(sessionId) || !SAFE_ID.test(agentId)) return undefined;
    const meta = join(this.projects, project, sessionId, 'subagents', `agent-${agentId}.meta.json`);
    try {
      const parsed: unknown = JSON.parse(readFileSync(meta, 'utf8'));
      const type = (parsed as { agentType?: unknown }).agentType;
      return typeof type === 'string' ? type : undefined;
    } catch {
      return undefined;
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
