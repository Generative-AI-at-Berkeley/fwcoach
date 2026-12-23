import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { Harness } from '@fwcoach/contracts';
import { z } from 'zod';

import type { Logger } from '../../logger.js';
import type {
  CollectContext,
  CollectResult,
  Cursor,
  DetectResult,
  HarnessAdapter,
  Observation,
} from '../types.js';
import { bubbleObservations, needsToolResult, sessionOf, sessionStart } from './observations.js';
import {
  type ComposerRecord,
  parseBubble,
  parseComposer,
  parseToolResult,
  safeId,
  sendableId,
  type ToolResult,
} from './records.js';
import { type KvRow, StateDb } from './store.js';
import {
  FORMAT,
  KeyPrefix,
  VERIFIED_BUBBLE_VERSIONS,
  VERIFIED_COMPOSER_VERSIONS,
} from './values.js';
import { WorkspaceNames } from './workspaces.js';

// Rows scanned per pass. A large database is caught up over several passes.
const MAX_ROWS = 20_000;
// How far either side of the rows being read a tool result is looked for.
// On a real database a result sat within 50 rows of its bubble.
const JOIN_WINDOW = 2_000;
// A value larger than this is skipped. Real composer and bubble rows are a few kB.
const MAX_VALUE_BYTES = 8 * 1024 * 1024;
// Passes a finished edit at the end of the table is held for its tool result.
const MAX_JOIN_WAITS = 3;

export interface CursorOptions {
  /** Cursor's user folder. Defaults to the platform's. */
  userDir?: string;
  /** Given counts, versions and error codes. Never a key, a value or a path. */
  logger?: Pick<Logger, 'warn'>;
  /** Rows scanned per pass. Tests make it small. */
  maxRows?: number;
  /** Rows either side of a pass searched for tool results. Tests make it small. */
  joinWindow?: number;
}

/**
 * Where the last pass stopped. `lastKey` and `lastBytes` describe the row at
 * `rowid`, so the next pass can tell whether that row was rewritten in place
 * or the table was renumbered. Stays on this machine.
 */
const PassState = z.object({
  rowid: z.number().int().nonnegative(),
  lastKey: z.string(),
  lastBytes: z.number().int().nonnegative(),
  waits: z.number().int().nonnegative(),
});
type PassState = z.infer<typeof PassState>;

/** Rows a pass could not use. Counts only, for one warning per pass. */
interface Skipped {
  malformed: number;
  oversized: number;
  unjoined: number;
  legacyInline: number;
  unreadableWorkspaces: number;
}

/**
 * Reads Cursor IDE sessions from `state.vscdb`. See docs/formats/cursor.md
 * for the format, the fields read and why the file is opened immutable.
 *
 * A pass reads the rows written since the last one, in `rowid` order, and
 * joins each finished edit to its `agentKv` tool result on the tool call ID.
 */
export class CursorAdapter implements HarnessAdapter {
  readonly harness = Harness.Cursor;
  private readonly dbPath: string;
  private readonly logger: Pick<Logger, 'warn'> | undefined;
  private readonly maxRows: number;
  private readonly joinWindow: number;
  private readonly reportedVersions = new Set<string>();
  private readonly workspaces: WorkspaceNames;

  constructor(options: CursorOptions = {}) {
    const userDir = options.userDir ?? defaultCursorUserDir();
    this.dbPath = join(userDir, 'globalStorage', 'state.vscdb');
    this.workspaces = new WorkspaceNames(userDir);
    this.logger = options.logger;
    this.maxRows = options.maxRows ?? MAX_ROWS;
    this.joinWindow = options.joinWindow ?? JOIN_WINDOW;
  }

  /**
   * Installed when `state.vscdb` exists. The layout is known when it has the
   * `cursorDiskKV` table. Anything else is a warning, and nothing is read.
   */
  detect(): Promise<DetectResult> {
    if (!existsSync(this.dbPath)) {
      return Promise.resolve({ installed: false, formats: [], warnings: [] });
    }
    const unknown = (warning: string): DetectResult => ({
      installed: true,
      formats: [],
      warnings: [warning],
    });
    let db: StateDb;
    try {
      db = StateDb.open(this.dbPath);
    } catch (error) {
      return Promise.resolve(
        unknown(
          `Cursor's state.vscdb could not be opened (${errorCode(error)}), so no Cursor sessions are read. It is retried on the next pass.`,
        ),
      );
    }
    try {
      if (!db.hasSessionTable()) {
        return Promise.resolve(
          unknown(
            'Cursor sessions are not in the known layout (table cursorDiskKV in state.vscdb), so none are read. Check docs/formats/cursor.md against this Cursor version.',
          ),
        );
      }
      return Promise.resolve({
        installed: true,
        formats: [FORMAT],
        warnings: this.versionWarnings(db),
      });
    } catch (error) {
      return Promise.resolve(
        unknown(
          `Cursor's state.vscdb could not be read (${errorCode(error)}), so no Cursor sessions are read. It is retried on the next pass.`,
        ),
      );
    } finally {
      db.close();
    }
  }

  /** Looks at one session and one bubble for a record version or layout not seen before. */
  private versionWarnings(db: StateDb): string[] {
    const warnings: string[] = [];
    const composerText = db.sample(KeyPrefix.Composer, MAX_VALUE_BYTES);
    const composer = composerText === undefined ? undefined : parseComposer(composerText);
    const bubbleText = db.sample(KeyPrefix.Bubble, MAX_VALUE_BYTES);
    const bubble = bubbleText === undefined ? undefined : parseBubble(bubbleText);
    if (composer?.legacyInline === true) {
      warnings.push(
        'Cursor keeps messages inside the session record here, which is the layout of an older Cursor. Those sessions are not read. Update Cursor, or check docs/formats/cursor.md.',
      );
    }
    const unverified = [
      ...(composer?.version !== undefined && !VERIFIED_COMPOSER_VERSIONS.has(composer.version)
        ? [`session record version ${String(composer.version)}`]
        : []),
      ...(bubble?.version !== undefined && !VERIFIED_BUBBLE_VERSIONS.has(bubble.version)
        ? [`message record version ${String(bubble.version)}`]
        : []),
    ];
    if (unverified.length > 0) {
      warnings.push(
        `Cursor wrote a ${unverified.join(' and a ')} that docs/formats/cursor.md has not been checked against. Sessions are still read. Check the document against this Cursor version.`,
      );
    }
    return warnings;
  }

  collect(ctx: CollectContext): Promise<CollectResult> {
    const unchanged: CollectResult = { observations: [], cursor: ctx.since ?? {} };
    if (!existsSync(this.dbPath)) return Promise.resolve(unchanged);
    let db: StateDb | undefined;
    try {
      db = StateDb.open(this.dbPath);
      if (!db.hasSessionTable()) return Promise.resolve(unchanged);
      return Promise.resolve(this.readPass(db, decode(ctx.since), ctx.signal));
    } catch (error) {
      // Cursor was mid-write, or the file is not a database. The pass's events
      // are dropped and the cursor stays, so the same rows are read next time.
      // Only the error code is logged: the message can hold the path.
      this.logger?.warn(
        { harness: this.harness, code: errorCode(error) },
        'could not read the Cursor database, retrying next pass',
      );
      return Promise.resolve(unchanged);
    } finally {
      db?.close();
    }
  }

  private readPass(db: StateDb, saved: PassState | undefined, signal: AbortSignal): CollectResult {
    const max = db.maxRowid();
    const from = saved === undefined ? 0 : resumeAfter(db, saved, max);
    const to = Math.min(max, from + this.maxRows);
    if (to <= from) return { observations: [], cursor: saved ?? {} };

    const results = new Map<string, ToolResult>();
    for (const text of db.toolResultRows(
      from - this.joinWindow,
      to + this.joinWindow,
      MAX_VALUE_BYTES,
    )) {
      const parsed = parseToolResult(text);
      if (parsed !== undefined) results.set(parsed.toolCallId, parsed.result);
    }

    const skipped: Skipped = {
      malformed: 0,
      oversized: 0,
      unjoined: 0,
      legacyInline: 0,
      unreadableWorkspaces: 0,
    };
    // Most session records name no workspace. The workspaces are read at most
    // once a pass, and only when a record needs them.
    let workspaceNames: ReadonlyMap<string, string> | undefined;
    const named = (id: string, record: ComposerRecord): ComposerRecord => {
      if (record.repoName !== undefined) return record;
      if (workspaceNames === undefined) {
        const loaded = this.workspaces.load();
        workspaceNames = loaded.names;
        skipped.unreadableWorkspaces = loaded.unreadable;
      }
      // A subagent run sits in its parent's workspace.
      const repoName =
        workspaceNames.get(id) ??
        (record.parent === undefined ? undefined : workspaceNames.get(record.parent));
      return repoName === undefined ? record : { ...record, repoName };
    };

    const composers = new Map<string, ComposerRecord | undefined>();
    const composer = (id: string): ComposerRecord | undefined => {
      if (!composers.has(id)) {
        const text = db.valueOf(`${KeyPrefix.Composer}${id}`, MAX_VALUE_BYTES);
        const record = text === undefined ? undefined : parseComposer(text);
        composers.set(id, record === undefined ? undefined : named(id, record));
      }
      return composers.get(id);
    };
    const exists = (id: string) => composer(id) !== undefined;

    const waits = saved?.waits ?? 0;
    const observations: Observation[] = [];
    let end = to;
    let held = false;
    for (const row of db.sessionRows(from, to, MAX_VALUE_BYTES)) {
      if (signal.aborted) {
        end = row.rowid - 1;
        break;
      }
      if (row.value === undefined) {
        skipped.oversized += 1;
        continue;
      }
      if (row.key.startsWith(KeyPrefix.Composer)) {
        const found = this.fromComposer(row, row.value, exists, named, skipped);
        if (found !== undefined) observations.push(found);
        continue;
      }
      const [composerKey, bubbleKey] = row.key.slice(KeyPrefix.Bubble.length).split(':');
      const composerId = composerKey === undefined ? undefined : sendableId(composerKey);
      const bubbleId = safeId(bubbleKey);
      const bubble = parseBubble(row.value);
      if (
        composerKey === undefined ||
        composerId === undefined ||
        bubbleId === undefined ||
        bubble === undefined
      ) {
        skipped.malformed += 1;
        continue;
      }
      this.reportVersion('message', bubble.version, VERIFIED_BUBBLE_VERSIONS);
      const result =
        bubble.tool?.toolCallId === undefined ? undefined : results.get(bubble.tool.toolCallId);
      if (result === undefined && needsToolResult(bubble)) {
        // The result is written after the bubble. At the end of the table it
        // may not be there yet, so stop here and read this row again next pass.
        if (row.rowid > max - this.joinWindow && waits < MAX_JOIN_WAITS) {
          end = row.rowid - 1;
          held = true;
          break;
        }
        skipped.unjoined += 1;
      }
      const record = composer(composerKey);
      const ref = sessionOf(composerId, record, exists);
      for (const found of bubbleObservations(bubbleId, bubble, ref, record, result)) {
        observations.push(found);
      }
    }

    if (Object.values(skipped).some((n) => n > 0)) {
      this.logger?.warn({ harness: this.harness, ...skipped }, 'skipped Cursor records');
    }
    const last = db.lastRowUpTo(end);
    const cursor: PassState = {
      rowid: last?.rowid ?? 0,
      lastKey: last?.key ?? '',
      lastBytes: last?.bytes ?? 0,
      waits: held ? waits + 1 : 0,
    };
    return { observations, cursor };
  }

  private fromComposer(
    row: KvRow,
    value: string,
    exists: (composerId: string) => boolean,
    named: (composerId: string, record: ComposerRecord) => ComposerRecord,
    skipped: Skipped,
  ): Observation | undefined {
    const composerId = safeId(row.key.slice(KeyPrefix.Composer.length));
    const parsed = parseComposer(value);
    if (composerId === undefined || parsed === undefined) {
      skipped.malformed += 1;
      return undefined;
    }
    this.reportVersion('session', parsed.version, VERIFIED_COMPOSER_VERSIONS);
    if (parsed.legacyInline) skipped.legacyInline += 1;
    const record = named(composerId, parsed);
    return sessionStart(sessionOf(composerId, record, exists), record);
  }

  /** Warns once per record version the format document was not checked against. */
  private reportVersion(kind: string, version: number | undefined, verified: ReadonlySet<number>) {
    if (version === undefined || verified.has(version)) return;
    const name = `${kind}:${String(version)}`;
    if (this.reportedVersions.has(name)) return;
    this.reportedVersions.add(name);
    this.logger?.warn(
      { harness: this.harness, record: kind, version },
      'unverified Cursor record version, read anyway',
    );
  }
}

/**
 * The row to read after. Normally where the last pass stopped. Two things
 * move it (docs/formats/cursor.md, "Safe reading"):
 *
 * - A rowid is reused when the newest row is deleted and another is written.
 *   The same key with a new length means reading that row again.
 * - The rows can be renumbered. Then nothing the cursor says holds, and
 *   reading starts over. Event IDs are stable, so a second read sends nothing new.
 */
function resumeAfter(db: StateDb, saved: PassState, max: number): number {
  if (saved.rowid === 0) return 0;
  if (max < saved.rowid) return 0;
  const at = db.rowAt(saved.rowid);
  if (at?.key === saved.lastKey) {
    return at.bytes === saved.lastBytes ? saved.rowid : saved.rowid - 1;
  }
  // Another row has the slot. Rowids below the newest are never reused, so
  // either the table was renumbered or the newest row was deleted and its
  // rowid taken. The two cannot be told apart, so take the safe one.
  if (at !== undefined) return 0;
  // The slot is empty: the row was rewritten, which moves it up, or deleted.
  // Finding it lower down means the table was renumbered.
  const moved = db.rowidOf(saved.lastKey);
  return moved !== undefined && moved < saved.rowid ? 0 : saved.rowid;
}

function decode(cursor: Cursor | undefined): PassState | undefined {
  const parsed = PassState.safeParse(cursor);
  return parsed.success ? parsed.data : undefined;
}

/** Cursor's user folder on this platform. The Cursor Agent adapter reads it too. */
export function defaultCursorUserDir(): string {
  const home = homedir();
  if (process.platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Cursor', 'User');
  }
  if (process.platform === 'win32') return join(home, 'AppData', 'Roaming', 'Cursor', 'User');
  return join(home, '.config', 'Cursor', 'User');
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : error instanceof Error ? error.name : 'unknown';
}
