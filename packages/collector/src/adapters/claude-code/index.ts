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
  HarnessAdapter,
  Observation,
} from '../types.js';
import { readCompleteLines } from './lines.js';
import { FileState, freshState, parseLines } from './parser.js';

/** The layout in docs/formats/claude-code.md, checked on 2.1.332 and 2.1.336. */
const FORMAT = 'projects-jsonl';

// IDs from transcripts become path segments, so anything else is refused.
const SAFE_ID = /^[\w-]{1,128}$/;

export interface ClaudeCodeOptions {
  /** The Claude Code config folder. Defaults to ~/.claude. */
  root?: string;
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

  constructor(options: ClaudeCodeOptions = {}) {
    this.projects = join(options.root ?? join(homedir(), '.claude'), 'projects');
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
    const { lines, end } = await readCompleteLines(file.path, state.o);
    const parsed = parseLines(lines, state, {
      sessionId: file.sessionId,
      agentType: (agentId) => this.agentType(file.project, file.sessionId, agentId),
    });
    // A loop, not push(...parsed): a long transcript would overflow the argument limit.
    for (const observation of parsed) out.push(observation);
    state.o = end;
    return state;
  }

  /** Every `<project>/<sessionId>.jsonl`, sorted so output order is stable. */
  private async transcripts(): Promise<Transcript[]> {
    const found: Transcript[] = [];
    for (const project of await listDir(this.projects)) {
      if (!project.isDirectory()) continue;
      for (const entry of await listDir(join(this.projects, project.name))) {
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        const sessionId = entry.name.slice(0, -'.jsonl'.length);
        found.push({
          key: `${project.name}/${entry.name}`,
          path: join(this.projects, project.name, entry.name),
          project: project.name,
          sessionId,
        });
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
  sessionId: string;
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
