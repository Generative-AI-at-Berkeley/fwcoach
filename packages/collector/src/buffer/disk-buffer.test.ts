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

bufferContract('DiskBuffer', (maxBytes) =>
  Promise.resolve(DiskBuffer.open(freshDir(), maxBytes, silent)),
);

describe('DiskBuffer durability', () => {
  it('creates stateDir readable by its owner only', () => {
    const stateDir = join(freshDir(), 'state');
    DiskBuffer.open(stateDir, 1_000_000, silent).close();
    expect(statSync(stateDir).mode & 0o777).toBe(0o700);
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
  });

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

  it('drops a buffered event that no longer validates instead of failing every flush', async () => {
    const stateDir = freshDir();
    const valid = TelemetryEvent.parse(
      JSON.parse(
        readFileSync(
          createRequire(import.meta.url).resolve(
            '@fwcoach/contracts/fixtures/v2/sessionStart.json',
          ),
          'utf8',
        ),
      ),
    );
    DiskBuffer.open(stateDir, 1_000_000, silent).close();
    const raw = new DatabaseSync(join(stateDir, BUFFER_FILE));
    raw
      .prepare('INSERT INTO events (event_id, body, bytes) VALUES (?, ?, ?)')
      .run('old-version-event', '{"event_type":"retired_type"}', 30);
    raw.close();
    const buffer = DiskBuffer.open(stateDir, 1_000_000, silent);
    await buffer.append([valid]);

    expect(
      (await buffer.peek({ maxEvents: 10, maxBytes: 1_000_000 })).map((e) => e.event_id),
    ).toEqual([valid.event_id]);
    expect((await buffer.stats()).events).toBe(1);
    expect(existsSync(join(stateDir, BUFFER_FILE))).toBe(true);
    buffer.close();
  });
});
