import { readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import { EventType, Harness } from '@fwcoach/contracts';

import type { Logger } from '../../logger.js';
import { readCompleteLines } from '../claude-code/lines.js';
import type {
  CollectContext,
  CollectResult,
  Cursor,
  DetectResult,
  DriftCounts,
  HarnessAdapter,
  Observation,
} from '../types.js';
import { KiroDrift } from './drift.js';
import { parseTurns, type SessionFacts } from './parser.js';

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

/** What the cursor keeps per session: the byte offset after the last whole turn, and whether sessionStart went out. */
interface SessionState {
  o: number;
  s: 0 | 1;
}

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
  private readonly driftCounter: KiroDrift;

  constructor(options: KiroOptions = {}) {
    this.sessions = join(options.root ?? join(homedir(), '.kiro'), 'sessions');
    this.driftCounter = new KiroDrift((name) =>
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
      } catch {
        // Unreadable right now (deleted, mid-rewrite, permissions). Keep the old position and retry.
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
    // A file shorter than our offset was replaced, so start it again. Event IDs
    // are stable, so anything re-sent is de-duplicated upstream.
    const state: SessionState =
      saved !== undefined && saved.o <= size ? { ...saved } : { o: 0, s: saved?.s ?? 0 };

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
    const { lines } = await readCompleteLines(messages, state.o);
    const { observations, consumed } = parseTurns(lines, facts, this.driftCounter);
    for (const observation of observations) out.push(observation);
    // Advance only past whole turns. Each line was split off a newline, hence the +1.
    for (const line of lines.slice(0, consumed)) state.o += Buffer.byteLength(line, 'utf8') + 1;
    return state;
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
    return { o: parsed.o, s: parsed.s === 1 ? 1 : 0 };
  } catch {
    return undefined;
  }
}

async function isDir(path: string): Promise<boolean> {
  return stat(path).then(
    (s) => s.isDirectory(),
    () => false,
  );
}

async function listDir(path: string) {
  return readdir(path, { withFileTypes: true }).catch(() => []);
}
