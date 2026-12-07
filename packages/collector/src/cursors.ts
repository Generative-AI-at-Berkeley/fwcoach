import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';

import type { Harness } from '@fwcoach/contracts';
import { z } from 'zod';

import type { Cursor } from './adapters/types.js';
import type { Logger } from './logger.js';

/** Where each adapter got to. `--dry-run` uses a plain Map so it moves nothing. */
export interface CursorStore {
  get(harness: Harness): Cursor | undefined;
  /** Durable when it returns. */
  set(harness: Harness, cursor: Cursor): void;
}

export const CURSOR_FILE = 'cursors.json';

const StoredCursors = z.record(z.string(), z.record(z.string(), z.union([z.string(), z.number()])));

/**
 * Cursors in stateDir/cursors.json, mode 0600. Every write goes to a temp
 * file, is fsynced and renamed, and the directory is fsynced, so a crash
 * leaves the old cursors or the new ones, never half. Losing the file costs only a re-read: event IDs are
 * stable, so the server drops the duplicates.
 */
export class FileCursorStore implements CursorStore {
  private constructor(
    private readonly stateDir: string,
    private readonly path: string,
    private readonly cursors: Record<string, Cursor>,
  ) {}

  /** A file that does not parse is moved aside, and every adapter starts from the beginning. */
  static open(stateDir: string, logger: Logger): FileCursorStore {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const path = join(stateDir, CURSOR_FILE);
    let raw: string;
    try {
      raw = readFileSync(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return new FileCursorStore(stateDir, path, {});
      throw error;
    }
    try {
      return new FileCursorStore(stateDir, path, StoredCursors.parse(JSON.parse(raw)));
    } catch {
      const aside = `${path}.corrupt-${String(Date.now())}`;
      renameSync(path, aside);
      logger.warn(
        { movedTo: aside },
        'cursor file unreadable, moved aside, reading from the start',
      );
      return new FileCursorStore(stateDir, path, {});
    }
  }

  get(harness: Harness): Cursor | undefined {
    return this.cursors[harness];
  }

  set(harness: Harness, cursor: Cursor): void {
    this.cursors[harness] = cursor;
    const temp = `${this.path}.tmp`;
    // `open` sets the mode only when it creates the file, so a 0644 leftover
    // from a crash would carry over to cursors.json.
    rmSync(temp, { force: true });
    const fd = openSync(temp, 'wx', 0o600);
    try {
      writeSync(fd, JSON.stringify(this.cursors));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, this.path);
    // The rename is durable only once the directory entry is on disk.
    const dir = openSync(this.stateDir, 'r');
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  }
}

/**
 * The saved cursors for `--dry-run`, read without touching the file. One that
 * is missing or does not parse gives no cursors, as `FileCursorStore.open`
 * would after moving it aside.
 */
export function readCursors(stateDir: string): Map<Harness, Cursor> {
  let raw: string;
  try {
    raw = readFileSync(join(stateDir, CURSOR_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    throw error;
  }
  try {
    return new Map(Object.entries(StoredCursors.parse(JSON.parse(raw))) as [Harness, Cursor][]);
  } catch {
    return new Map();
  }
}
