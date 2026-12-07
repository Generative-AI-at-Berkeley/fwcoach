import { mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { TelemetryEvent } from '@fwcoach/contracts';

import type { Logger } from '../logger.js';
import type { BufferStats, EventBuffer } from './types.js';

export const BUFFER_FILE = 'buffer.sqlite';

/**
 * The daemon's durable buffer: one SQLite file in stateDir (ADR 0013).
 *
 * WAL with synchronous=FULL fsyncs every commit, so a resolved append
 * survives kill -9 and power loss. A torn final write is a WAL frame without
 * a valid commit, which SQLite discards on the next open, keeping everything
 * before it.
 */
export class DiskBuffer implements EventBuffer {
  private evicted = 0;

  private constructor(
    private readonly db: DatabaseSync,
    private readonly maxBytes: number,
  ) {}

  /**
   * Opens or creates the buffer in `stateDir`. A file SQLite cannot read is
   * moved aside with a warning and replaced, so a corrupt buffer costs its
   * contents but never puts the daemon in a crash loop.
   */
  static open(stateDir: string, maxBytes: number, logger: Logger): DiskBuffer {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const path = join(stateDir, BUFFER_FILE);
    let db: DatabaseSync;
    try {
      db = openDatabase(path);
    } catch (error) {
      const aside = `${path}.corrupt-${Date.now()}`;
      logger.warn({ err: error, movedTo: aside }, 'buffer unreadable, moved aside');
      // WAL and shared-memory files belong to the corrupt database. Left in
      // place they would be replayed into the new one.
      for (const suffix of ['', '-wal', '-shm']) renameIfExists(path + suffix, aside + suffix);
      db = openDatabase(path);
    }
    return new DiskBuffer(db, maxBytes);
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

  peek({
    maxEvents,
    maxBytes,
  }: {
    maxEvents: number;
    maxBytes: number;
  }): Promise<TelemetryEvent[]> {
    const rows = this.db
      .prepare('SELECT body, bytes FROM events ORDER BY seq LIMIT ?')
      .all(maxEvents) as { body: string; bytes: number }[];
    const out: TelemetryEvent[] = [];
    let bytes = 0;
    for (const row of rows) {
      if (out.length > 0 && bytes + row.bytes > maxBytes) break;
      out.push(TelemetryEvent.parse(JSON.parse(row.body)));
      bytes += row.bytes;
    }
    return Promise.resolve(out);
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

function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        body TEXT NOT NULL,
        bytes INTEGER NOT NULL
      );
    `);
    const check = db.prepare('PRAGMA quick_check').get() as { quick_check: string };
    if (check.quick_check !== 'ok') throw new Error(`quick_check: ${check.quick_check}`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function renameIfExists(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
