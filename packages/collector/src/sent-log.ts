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

import { DeliveryMessage, type TelemetryEvent, wrap } from '@fwcoach/contracts';
import { z } from 'zod';

import type { Logger } from './logger.js';
import type { Uploader } from './upload/uploader.js';

export const SENT_LOG_FILE = 'sent.jsonl';
/** `fwcoach show` can look back this far. Older entries are dropped. */
const SENT_LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Past this the oldest entries are dropped, whatever their age. */
const SENT_LOG_MAX_BYTES = 10 * 1024 * 1024;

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
   * Rewrites the whole file through a temp file and a rename, so a crash
   * leaves the old log or the new one, and the bounds are applied on every
   * write. At 10 MB, once per accepted batch, that is cheap.
   */
  append(events: readonly TelemetryEvent[]): void {
    const now = this.now();
    const cutoff = now.getTime() - SENT_LOG_MAX_AGE_MS;
    const lines = this.lines().filter((line) => sentAt(line) >= cutoff);
    const sent = now.toISOString();
    for (const event of events) {
      lines.push(JSON.stringify({ sent_at: sent, message: wrap(event) }));
    }
    let bytes = lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
    let first = 0;
    while (bytes > SENT_LOG_MAX_BYTES && first < lines.length) {
      bytes -= Buffer.byteLength(lines[first++] ?? '') + 1;
    }
    this.write(lines.slice(first));
  }

  /** Messages sent at or after `since`, oldest first. Reads only: no file is created. */
  read(since: Date): DeliveryMessage[] {
    const out: DeliveryMessage[] = [];
    for (const line of this.lines()) {
      const entry = parseLine(Entry, line);
      if (entry !== undefined && Date.parse(entry.sent_at) >= since.getTime()) {
        out.push(entry.message);
      }
    }
    return out;
  }

  private lines(): string[] {
    let raw: string;
    try {
      raw = readFileSync(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    return raw.split('\n').filter((line) => line !== '');
  }

  /**
   * A leftover temp file is removed first because `open` sets the mode only
   * when it creates the file, and a 0644 leftover would carry over.
   */
  private write(lines: readonly string[]): void {
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const temp = `${this.path}.tmp`;
    rmSync(temp, { force: true });
    const fd = openSync(temp, 'wx', 0o600);
    try {
      writeSync(fd, lines.map((line) => `${line}\n`).join(''));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, this.path);
  }
}

/** A line that does not parse sorts as oldest, so the next append drops it. */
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
