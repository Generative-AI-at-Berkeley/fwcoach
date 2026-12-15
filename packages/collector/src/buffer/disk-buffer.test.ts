import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { TelemetryEvent } from '@fwcoach/contracts';

import { describe, expect, it } from 'vitest';

import { createLogger } from '../logger.js';
import { bufferContract } from './buffer.contract.js';
import { BUFFER_FILE, DiskBuffer } from './disk-buffer.js';

const silent = createLogger('silent');
const freshDir = () => mkdtempSync(join(tmpdir(), 'fwcoach-buffer-'));
const valid = TelemetryEvent.parse(
  JSON.parse(
    readFileSync(
      createRequire(import.meta.url).resolve('@fwcoach/contracts/fixtures/v2/sessionStart.json'),
      'utf8',
    ),
  ),
);

bufferContract('DiskBuffer', (maxBytes) =>
  Promise.resolve(DiskBuffer.open(freshDir(), maxBytes, silent)),
);

describe('DiskBuffer durability', () => {
  it('creates stateDir readable by its owner only', () => {
    const stateDir = join(freshDir(), 'state');
    DiskBuffer.open(stateDir, 1_000_000, silent).close();
    expect(statSync(stateDir).mode & 0o777).toBe(0o700);
  });

  it('flushes the drive cache on commit, as the cursor file does', () => {
    const buffer = DiskBuffer.open(freshDir(), 1_000_000, silent);
    // Both pragmas are per connection, so only the buffer's own one can show them.
    const { db } = buffer as unknown as { db: DatabaseSync };

    expect(db.prepare('PRAGMA fullfsync').get()).toEqual({ fullfsync: 1 });
    expect(db.prepare('PRAGMA checkpoint_fullfsync').get()).toEqual({ checkpoint_fullfsync: 1 });
    buffer.close();
  });

  it('keeps every resolved append after kill -9 mid-write', async () => {
    const stateDir = freshDir();
    const writer = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--conditions=@fwcoach/source',
        fileURLToPath(new URL('../../test/buffer-crash-writer.ts', import.meta.url)),
        stateDir,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    const resolved: string[] = [];
    let partial = '';
    writer.stdout.setEncoding('utf8');
    writer.stdout.on('data', (chunk: string) => {
      const lines = (partial + chunk).split('\n');
      partial = lines.pop() ?? '';
      resolved.push(...lines);
      if (resolved.length >= 300) writer.kill('SIGKILL');
    });
    const exit = await new Promise<NodeJS.Signals | null>((done) =>
      writer.on('exit', (_code, signal) => {
        done(signal);
      }),
    );
    expect(exit).toBe('SIGKILL');

    const reopened = DiskBuffer.open(stateDir, 100_000_000, silent);
    const stored = new Set(
      (await reopened.peek({ maxEvents: 100_000, maxBytes: Number.MAX_SAFE_INTEGER })).map(
        (e) => e.event_id,
      ),
    );
    expect(resolved.filter((id) => !stored.has(id))).toEqual([]);
    reopened.close();
    // 300 commits, each a full drive flush on macOS, plus a tsx child start.
    // That passes 5 s on a busy laptop.
  }, 30_000);

  it('moves a corrupt buffer aside, warns, and starts empty', async () => {
    const stateDir = freshDir();
    writeFileSync(join(stateDir, BUFFER_FILE), 'not a sqlite database '.repeat(400));
    const lines: string[] = [];
    const logger = createLogger(
      'warn',
      new Writable({
        write(chunk: Buffer, _encoding, done) {
          lines.push(chunk.toString());
          done();
        },
      }),
    );

    const buffer = DiskBuffer.open(stateDir, 1_000_000, logger);

    expect((await buffer.stats()).events).toBe(0);
    expect(readdirSync(stateDir).some((f) => f.startsWith(`${BUFFER_FILE}.corrupt-`))).toBe(true);
    expect(lines.join('')).toContain('buffer unreadable, moved aside');
    buffer.close();
  });

  it('keeps a buffer it cannot open for a reason other than corruption', () => {
    const stateDir = freshDir();
    mkdirSync(join(stateDir, BUFFER_FILE));

    expect(() => DiskBuffer.open(stateDir, 1_000_000, silent)).toThrow();
    expect(statSync(join(stateDir, BUFFER_FILE)).isDirectory()).toBe(true);
    expect(readdirSync(stateDir)).toEqual([BUFFER_FILE]);
  });

  it('drops a buffered event that no longer validates and counts it', async () => {
    const stateDir = freshDir();
    seedRow(stateDir, 'old-version-event', '{"event_type":"retired_type"}');
    const buffer = DiskBuffer.open(stateDir, 1_000_000, silent);
    await buffer.append([valid]);

    expect(
      (await buffer.peek({ maxEvents: 10, maxBytes: 1_000_000, ides: [valid.source.ide] })).map(
        (e) => e.event_id,
      ),
    ).toEqual([valid.event_id]);
    expect(await buffer.stats()).toMatchObject({ events: 1, evicted: 1 });
    expect(existsSync(join(stateDir, BUFFER_FILE))).toBe(true);
    buffer.close();
  });

  it('drops a buffered event whose body is not JSON and counts it', async () => {
    const stateDir = freshDir();
    seedRow(stateDir, 'torn-event', '{"event_type":');
    const buffer = DiskBuffer.open(stateDir, 1_000_000, silent);
    await buffer.append([valid]);

    expect(
      (await buffer.peek({ maxEvents: 10, maxBytes: 1_000_000, ides: [valid.source.ide] })).map(
        (e) => e.event_id,
      ),
    ).toEqual([valid.event_id]);
    expect(await buffer.stats()).toMatchObject({ events: 1, evicted: 1 });
    buffer.close();
  });

  it('waits for another connection to release its write lock', async () => {
    const stateDir = freshDir();
    const buffer = DiskBuffer.open(stateDir, 1_000_000, silent);
    // The lock is held in another process, because append blocks this one's
    // event loop while it waits.
    const holder = spawn(
      process.execPath,
      [
        '-e',
        `const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
        db.exec('BEGIN IMMEDIATE');
        process.stdout.write('locked\\n');
        setTimeout(() => db.exec('COMMIT'), 300);`,
        join(stateDir, BUFFER_FILE),
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    await new Promise((locked) => holder.stdout.once('data', locked));

    await buffer.append([valid]);

    expect((await buffer.stats()).events).toBe(1);
    await new Promise((exited) => holder.on('exit', exited));
    buffer.close();
  });
});

function seedRow(stateDir: string, eventId: string, body: string): void {
  DiskBuffer.open(stateDir, 1_000_000, silent).close();
  const raw = new DatabaseSync(join(stateDir, BUFFER_FILE));
  raw
    .prepare('INSERT INTO events (event_id, body, bytes) VALUES (?, ?, ?)')
    .run(eventId, body, Buffer.byteLength(body));
  raw.close();
}
