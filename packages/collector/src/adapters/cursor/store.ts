import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { KeyPrefix } from './values.js';

/** One `cursorDiskKV` row. `value` is undefined when it is over the size limit. */
export interface KvRow {
  rowid: number;
  key: string;
  bytes: number;
  value: string | undefined;
}

/** Where a row is, without its value. */
export interface KvPosition {
  rowid: number;
  key: string;
  bytes: number;
}

const TABLE = 'cursorDiskKV';

// Tool results that carry something we read: an edit's line counts or a
// subagent's duration. Matched on the key name inside SQLite, so the values
// of every other agentKv row (file content, command output) are never loaded.
const RESULT_MARKERS = ['"linesAdded"', '"durationMs"'];

/**
 * Cursor's `state.vscdb`, read only (docs/formats/cursor.md, "Safe reading").
 *
 * `immutable=1` makes SQLite take no lock and create no journal, `-wal` or
 * `-shm` file, so this can never block Cursor or change its files. The price
 * is that a read during one of Cursor's commits can fail or return a torn
 * row. Callers treat any error as "try again next pass".
 *
 * Every query here is bounded: by a `rowid` range, by a key, or to one row.
 */
export class StateDb {
  private constructor(private readonly db: DatabaseSync) {}

  static open(path: string): StateDb {
    return new StateDb(openImmutable(path));
  }

  close(): void {
    this.db.close();
  }

  /** True when the table sessions live in exists with the columns we select. */
  hasSessionTable(): boolean {
    const columns = this.db
      .prepare(`SELECT name FROM pragma_table_info('${TABLE}')`)
      .all()
      .map((row) => row['name']);
    return columns.includes('key') && columns.includes('value');
  }

  maxRowid(): number {
    const row = this.db.prepare(`SELECT max(rowid) AS m FROM ${TABLE}`).get();
    return typeof row?.['m'] === 'number' ? row['m'] : 0;
  }

  rowAt(rowid: number): KvPosition | undefined {
    return position(
      this.db
        .prepare(`SELECT rowid, key, length(value) AS bytes FROM ${TABLE} WHERE rowid = ?`)
        .get(rowid),
    );
  }

  /** The last row at or before `rowid`. */
  lastRowUpTo(rowid: number): KvPosition | undefined {
    return position(
      this.db
        .prepare(
          `SELECT rowid, key, length(value) AS bytes FROM ${TABLE}
           WHERE rowid <= ? ORDER BY rowid DESC LIMIT 1`,
        )
        .get(rowid),
    );
  }

  rowidOf(key: string): number | undefined {
    const row = this.db.prepare(`SELECT rowid FROM ${TABLE} WHERE key = ?`).get(key);
    return typeof row?.['rowid'] === 'number' ? row['rowid'] : undefined;
  }

  /** One row by key, through the unique index. */
  valueOf(key: string, maxBytes: number): string | undefined {
    const row = this.db
      .prepare(`SELECT value FROM ${TABLE} WHERE key = ? AND length(value) <= ?`)
      .get(key, maxBytes);
    return text(row?.['value']);
  }

  /** Any one row under a key prefix, through the unique index. For `detect`. */
  sample(prefix: string, maxBytes: number): string | undefined {
    const row = this.db
      .prepare(
        `SELECT value FROM ${TABLE}
         WHERE key >= ? AND key < ? AND length(value) <= ? LIMIT 1`,
      )
      .get(prefix, upperBound(prefix), maxBytes);
    return text(row?.['value']);
  }

  /** Composer and bubble rows with `after < rowid <= upTo`, in row order. */
  *sessionRows(after: number, upTo: number, maxBytes: number): Generator<KvRow> {
    const rows = this.db
      .prepare(
        `SELECT rowid, key, length(value) AS bytes,
                CASE WHEN length(value) <= ? THEN value END AS value
         FROM ${TABLE}
         WHERE rowid > ? AND rowid <= ?
           AND ((key >= ? AND key < ?) OR (key >= ? AND key < ?))
         ORDER BY rowid`,
      )
      .iterate(
        maxBytes,
        after,
        upTo,
        KeyPrefix.Composer,
        upperBound(KeyPrefix.Composer),
        KeyPrefix.Bubble,
        upperBound(KeyPrefix.Bubble),
      );
    for (const row of rows) {
      const at = position(row);
      if (at !== undefined) yield { ...at, value: text(row['value']) };
    }
  }

  /** `agentKv` rows in the range that hold a tool result we read. Oversized rows are left out. */
  *toolResultRows(after: number, upTo: number, maxBytes: number): Generator<string> {
    const matches = RESULT_MARKERS.map(() => 'instr(value, CAST(? AS BLOB)) > 0').join(' OR ');
    const rows = this.db
      .prepare(
        `SELECT value FROM ${TABLE}
         WHERE rowid > ? AND rowid <= ? AND key >= ? AND key < ?
           AND length(value) <= ? AND (${matches})`,
      )
      .iterate(
        after,
        upTo,
        KeyPrefix.AgentKv,
        upperBound(KeyPrefix.AgentKv),
        maxBytes,
        ...RESULT_MARKERS,
      );
    for (const row of rows) {
      const value = text(row['value']);
      if (value !== undefined) yield value;
    }
  }
}

/**
 * One `ItemTable` value from a workspace's `state.vscdb`, opened the same way
 * as the global one and closed before returning. Only ever called with a key
 * from values.ts: the table also holds editor state we have no use for.
 */
export function workspaceItem(path: string, key: string, maxBytes: number): string | undefined {
  const db = openImmutable(path);
  try {
    const row = db
      .prepare(`SELECT value FROM ItemTable WHERE key = ? AND length(value) <= ?`)
      .get(key, maxBytes);
    return text(row?.['value']);
  } finally {
    db.close();
  }
}

function openImmutable(path: string): DatabaseSync {
  return new DatabaseSync(`${pathToFileURL(path).href}?mode=ro&immutable=1`, { readOnly: true });
}

/** The first key after every key that starts with `prefix`. Prefixes end in `:`. */
function upperBound(prefix: string): string {
  return `${prefix.slice(0, -1)};`;
}

function position(row: Record<string, unknown> | undefined): KvPosition | undefined {
  if (row === undefined) return undefined;
  const { rowid, key, bytes } = row;
  if (typeof rowid !== 'number' || typeof key !== 'string') return undefined;
  return { rowid, key, bytes: typeof bytes === 'number' ? bytes : 0 };
}

// The column is declared BLOB. Cursor writes text for most keys and bytes for agentKv.
function text(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return undefined;
}
