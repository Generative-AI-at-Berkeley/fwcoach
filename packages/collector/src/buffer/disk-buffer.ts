import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

import { TelemetryEvent } from '@fwcoach/contracts';

import type { Logger } from '../logger.js';
import type { BufferStats, EventBuffer } from './types.js';

export const BUFFER_FILE = 'buffer.sqlite';

/**
 * The daemon's durable buffer: one SQLite file in stateDir (ADR 0013).
 *
 * WAL with synchronous=FULL fsyncs every commit, and fullfsync makes that
 * fsync flush the drive cache on macOS, so a resolved append survives kill -9
 * and power loss. A torn final write is a WAL frame without a valid commit,
 * which SQLite discards on the next open, keeping everything before it.
 */
export class DiskBuffer implements EventBuffer {
  private evicted = 0;

  private constructor(
    private readonly db: DatabaseSync,
    private readonly maxBytes: number,
    private readonly logger: Logger,
  ) {}

  /**
   * Opens or creates the buffer in `stateDir`. A corrupt file is moved aside
   * with a warning and replaced, so it costs its contents but never puts the
   * daemon in a crash loop. Any other failure (permissions, a full disk, a
   * locked file) is thrown: the buffer may be healthy and must be kept.
   */
  static open(stateDir: string, maxBytes: number, logger: Logger): DiskBuffer {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const path = join(stateDir, BUFFER_FILE);
    let db: DatabaseSync;
    try {
      db = openDatabase(path);
    } catch (error) {
      if (!isCorrupt(error)) throw error;
      const aside = `${path}.corrupt-${Date.now()}`;
      logger.warn({ err: error, movedTo: aside }, 'buffer unreadable, moved aside');
      // WAL and shared-memory files belong to the corrupt database. Left in
      // place they would be replayed into the new one.
      for (const suffix of ['', '-wal', '-shm']) renameIfExists(path + suffix, aside + suffix);
      db = openDatabase(path);
    }
    return new DiskBuffer(db, maxBytes, logger);
  }

  append(events: readonly TelemetryEvent[]): Promise<void> {
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO events (event_id, body, bytes) VALUES (?, ?, ?)',
    );
    this.transaction(() => {
      for (const event of events) {
        const body = JSON.stringify(event);
        insert.run(event.event_id, body, Buffer.byteLength(body));
      }
      this.evictOverflow();
    });
    return Promise.resolve();
  }

  async peek({
    maxEvents,
    maxBytes,
    ides,
  }: {
    maxEvents: number;
    maxBytes: number;
    ides?: readonly string[];
  }): Promise<TelemetryEvent[]> {
    // Held events are skipped in the query, before the LIMIT, so a run of
    // them at the head of the buffer cannot fill the batch with nothing. A
    // body that is not JSON, or has no source.ide, is not held: it must reach
    // the drop below. json_extract throws on malformed JSON, hence the CASE.
    const rows = this.db
      .prepare(
        `SELECT event_id, body, bytes FROM events
         WHERE :ides IS NULL OR coalesce(
           CASE WHEN json_valid(body) THEN json_extract(body, '$.source.ide') END
             IN (SELECT value FROM json_each(:ides)),
           1)
         ORDER BY seq LIMIT :limit`,
      )
      .all({ ides: ides === undefined ? null : JSON.stringify(ides), limit: maxEvents }) as {
      event_id: string;
      body: string;
      bytes: number;
    }[];
    const out: TelemetryEvent[] = [];
    const invalid: string[] = [];
    let bytes = 0;
    for (const row of rows) {
      if (out.length > 0 && bytes + row.bytes > maxBytes) break;
      // A row written by another collector version may no longer parse or
      // validate. Left in place it would fail every flush, so it is dropped
      // and counted with the evictions.
      const event = parseEvent(row.body);
      if (event === undefined) {
        invalid.push(row.event_id);
        continue;
      }
      out.push(event);
      bytes += row.bytes;
    }
    if (invalid.length > 0) {
      this.logger.warn({ count: invalid.length }, 'buffered events no longer valid, dropped');
      await this.ack(invalid);
      this.evicted += invalid.length;
    }
    return out;
  }

  ack(eventIds: readonly string[]): Promise<void> {
    this.db
      .prepare('DELETE FROM events WHERE event_id IN (SELECT value FROM json_each(?))')
      .run(JSON.stringify(eventIds));
    return Promise.resolve();
  }

  stats(): Promise<BufferStats> {
    const row = this.db
      .prepare('SELECT count(*) AS events, coalesce(sum(bytes), 0) AS bytes FROM events')
      .get() as { events: number; bytes: number };
    return Promise.resolve({ events: row.events, bytes: row.bytes, evicted: this.evicted });
  }

  close(): void {
    this.db.close();
  }

  private evictOverflow(): void {
    const { total } = this.db
      .prepare('SELECT coalesce(sum(bytes), 0) AS total FROM events')
      .get() as { total: number };
    let over = total - this.maxBytes;
    if (over <= 0) return;
    const oldest = this.db
      .prepare('SELECT seq, bytes FROM events ORDER BY seq')
      .iterate() as Iterable<{
      seq: number;
      bytes: number;
    }>;
    const doomed: number[] = [];
    for (const row of oldest) {
      if (over <= 0) break;
      doomed.push(row.seq);
      over -= row.bytes;
    }
    this.db
      .prepare('DELETE FROM events WHERE seq IN (SELECT value FROM json_each(?))')
      .run(JSON.stringify(doomed));
    this.evicted += doomed.length;
  }

  private transaction(work: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      work();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}

/**
 * Every buffered event, oldest first, for `--dry-run`, held ones included
 * because they take buffer space. The dry run skips them when it picks what a
 * flush would send. Writes nothing: a read-only open of a WAL database creates
 * the -wal and -shm files when they are missing, so without them (no daemon
 * running, and everything checkpointed) the file is opened immutable instead.
 * Rows that no longer parse are skipped, as a flush would drop them.
 */
export function readBuffered(stateDir: string): TelemetryEvent[] {
  const path = join(stateDir, BUFFER_FILE);
  if (!existsSync(path)) return [];
  const url = pathToFileURL(path);
  if (!existsSync(`${path}-wal`)) url.searchParams.set('immutable', '1');
  const db = new DatabaseSync(url, { readOnly: true });
  try {
    const rows = db.prepare('SELECT body FROM events ORDER BY seq').all() as { body: string }[];
    return rows.flatMap((row) => parseEvent(row.body) ?? []);
  } finally {
    db.close();
  }
}

function parseEvent(body: string): TelemetryEvent | undefined {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return undefined;
  }
  const parsed = TelemetryEvent.safeParse(json);
  return parsed.success ? parsed.data : undefined;
}

function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  try {
    // A second connection (a status command, a dev run beside the daemon)
    // may hold the write lock briefly. Wait for it instead of failing.
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      -- Without these a macOS fsync stops at the drive cache, while the
      -- cursor file's fsync (F_FULLFSYNC) does not. Power loss could then
      -- keep a cursor past events the buffer lost.
      PRAGMA fullfsync = ON;
      PRAGMA checkpoint_fullfsync = ON;
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        body TEXT NOT NULL,
        bytes INTEGER NOT NULL
      );
    `);
    const check = db.prepare('PRAGMA quick_check').get() as { quick_check: string };
    if (check.quick_check !== 'ok') throw new QuickCheckFailed(`quick_check: ${check.quick_check}`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// SQLITE_CORRUPT and SQLITE_NOTADB, as primary result codes.
const CORRUPT_CODES = new Set([11, 26]);

function isCorrupt(error: unknown): boolean {
  if (error instanceof QuickCheckFailed) return true;
  const code = (error as { errcode?: unknown }).errcode;
  return typeof code === 'number' && CORRUPT_CODES.has(code & 0xff);
}

class QuickCheckFailed extends Error {}

function renameIfExists(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
