import {
  closeSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';

import { DeliveryMessage, type TelemetryEvent, wrap } from '@fwcoach/contracts';
import { z } from 'zod';

import type { Logger } from './logger.js';
import type { Uploader } from './upload/uploader.js';

export const SENT_LOG_FILE = 'sent.jsonl';
/** `fwcoach show` can look back this far. Older entries are dropped. */
const SENT_LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Past this the oldest entries are dropped, whatever their age. */
const SENT_LOG_MAX_BYTES = 10 * 1024 * 1024;
/** The file may grow to this before it is compacted back to the bounds. */
const SENT_LOG_COMPACT_AT_BYTES = 2 * SENT_LOG_MAX_BYTES;

const SentAt = z.object({ sent_at: z.iso.datetime() });
const Entry = SentAt.extend({ message: DeliveryMessage });

/**
 * What `fwcoach show` reads: every message ingest accepted, one JSON line
 * each, `{"sent_at": ..., "message": <DeliveryMessage>}`, in
 * stateDir/sent.jsonl (mode 0600). It holds only what already left the
 * machine, after the content policy, so keeping it adds no exposure beyond
 * what the pipeline already has.
 */
export class SentLog {
  private readonly path: string;

  constructor(
    private readonly stateDir: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.path = join(stateDir, SENT_LOG_FILE);
  }

  /**
   * Appends, and rewrites the file only once it passes twice the size bound,
   * so an accepted batch costs one small write. Not fsynced: power loss can
   * cost the last entries, and they only feed `fwcoach show`.
   */
  append(events: readonly TelemetryEvent[]): void {
    const sent = this.now().toISOString();
    const lines = events.map(
      (event) => `${JSON.stringify({ sent_at: sent, message: wrap(event) })}\n`,
    );
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const fd = openSync(this.path, 'a', 0o600);
    let size: number;
    try {
      writeSync(fd, lines.join(''));
      size = fstatSync(fd).size;
    } finally {
      closeSync(fd);
    }
    if (size > SENT_LOG_COMPACT_AT_BYTES) this.compact();
  }

  /**
   * Messages sent at or after `since`, oldest first, within the bounds
   * compaction keeps. Reads only: no file is created.
   */
  read(since: Date): DeliveryMessage[] {
    const from = Math.max(since.getTime(), this.cutoff());
    const out: DeliveryMessage[] = [];
    for (const line of this.newest()) {
      const entry = parseLine(Entry, line);
      if (entry !== undefined && Date.parse(entry.sent_at) >= from) {
        out.push(entry.message);
      }
    }
    return out;
  }

  private cutoff(): number {
    return this.now().getTime() - SENT_LOG_MAX_AGE_MS;
  }

  private newest(): string[] {
    return this.window()
      .toString('utf8')
      .split('\n')
      .filter((line) => line !== '');
  }

  /** The whole lines in the last SENT_LOG_MAX_BYTES of the file. */
  private window(): Buffer {
    let fd: number;
    try {
      fd = openSync(this.path, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Buffer.alloc(0);
      throw error;
    }
    try {
      const size = fstatSync(fd).size;
      const trimmed = size > SENT_LOG_MAX_BYTES;
      // One byte before the window, so a line starting exactly at it is kept.
      const start = trimmed ? size - SENT_LOG_MAX_BYTES - 1 : 0;
      const chunk = Buffer.alloc(size - start);
      const read = chunk.subarray(0, readSync(fd, chunk, 0, chunk.length, start));
      if (!trimmed) return read;
      // Up to the first newline is a line that started before the window.
      const newline = read.indexOf(0x0a);
      return newline === -1 ? Buffer.alloc(0) : read.subarray(newline + 1);
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Rewrites the file to the bounds through a temp file and a rename, so a
   * crash leaves the old log or the new one. A leftover temp file is removed
   * first because `open` sets the mode only when it creates the file, and a
   * 0644 leftover would carry over.
   */
  private compact(): void {
    const window = this.window();
    const cutoff = this.cutoff();
    // Entries are in the order they were sent, so the old ones are all at the start.
    let offset = 0;
    while (offset < window.length) {
      const end = window.indexOf(0x0a, offset);
      const next = end === -1 ? window.length : end + 1;
      if (sentAt(window.subarray(offset, next).toString('utf8')) >= cutoff) break;
      offset = next;
    }
    const temp = `${this.path}.tmp`;
    rmSync(temp, { force: true });
    const fd = openSync(temp, 'wx', 0o600);
    try {
      writeSync(fd, window.subarray(offset));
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

/** A line that does not parse sorts as oldest, so compaction drops it when it leads. */
function sentAt(line: string): number {
  const entry = parseLine(SentAt, line);
  return entry === undefined ? Number.NEGATIVE_INFINITY : Date.parse(entry.sent_at);
}

function parseLine<S extends z.ZodType>(schema: S, line: string): z.infer<S> | undefined {
  try {
    const parsed = schema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Records each batch ingest accepted, fully or in part, in the sent log. A
 * partial batch is recorded whole: OTLP does not say which records were
 * refused. Batches that were not accepted are not recorded. The upload has
 * already happened, so a failed write is logged and the outcome stands.
 */
export function recordSent(uploader: Uploader, log: SentLog, logger: Logger): Uploader {
  return {
    async upload(events) {
      const outcome = await uploader.upload(events);
      if (outcome.kind === 'accepted' || outcome.kind === 'partial') {
        try {
          log.append(events);
        } catch (error) {
          logger.warn({ err: error }, 'sent log write failed, fwcoach show will miss this batch');
        }
      }
      return outcome;
    },
  };
}

/** One DeliveryMessage per line. `show` and `--dry-run` both print this. */
export function formatMessages(messages: readonly DeliveryMessage[]): string {
  return messages.map((message) => JSON.stringify(message)).join('\n');
}

/** `--last` for `fwcoach show`: whole minutes, hours or days. */
export function parseDuration(text: string): number {
  const match = /^(\d+)([mhd])$/.exec(text);
  if (match === null) {
    throw new Error(`Invalid --last "${text}". Give a duration like 30m, 24h or 7d.`);
  }
  return Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS];
}

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
