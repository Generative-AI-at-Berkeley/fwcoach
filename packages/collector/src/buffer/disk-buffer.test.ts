import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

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
});
