import {
  appendFileSync,
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Harness } from '@fwcoach/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { normalize } from '../../normalize/normalizer.js';
import type { Cursor, Observation } from '../types.js';
import { ClaudeCodeAdapter } from './index.js';

// Synthetic transcripts, one folder per case: `claude/` is a fake ~/.claude,
// `expected.json` the events it must produce. UPDATE_GOLDEN=1 rewrites them.
const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'fixtures', 'claude-code');
const cases = readdirSync(FIXTURES, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name);

const signal = new AbortController().signal;
const ctx = {
  harness: Harness.ClaudeCode,
  harnessVersion: null,
  agentVersion: '0.1.0',
  deviceId: 'dev_SYNTHETIC0001',
  sentAt: '2026-11-02T11:00:00.000Z',
  os: 'darwin',
  osVersion: '25.0.0',
};

async function collect(root: string, since?: Cursor) {
  return new ClaudeCodeAdapter({ root }).collect({ since, signal });
}

describe('ClaudeCodeAdapter golden files', () => {
  it.each(cases)('%s', async (name) => {
    const { observations } = await collect(join(FIXTURES, name, 'claude'));
    const events = observations.map((o) => normalize(o, ctx));
    const golden = join(FIXTURES, name, 'expected.json');
    if (process.env['UPDATE_GOLDEN'] === '1') {
      writeFileSync(golden, `${JSON.stringify(events, null, 2)}\n`);
    }
    expect(events).toEqual(JSON.parse(readFileSync(golden, 'utf8')));
  });
});

describe('ClaudeCodeAdapter', () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function copyCase(name: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'fwcoach-cc-'));
    temps.push(dir);
    cpSync(join(FIXTURES, name, 'claude'), dir, { recursive: true });
    return dir;
  }

  function transcriptOf(root: string): string {
    const project = join(root, 'projects', readdirSync(join(root, 'projects'))[0] as string);
    const file = readdirSync(project).find((f) => f.endsWith('.jsonl')) as string;
    return join(project, file);
  }

  it('detects an install by its projects folder', async () => {
    await expect(
      new ClaudeCodeAdapter({ root: join(FIXTURES, 'normal', 'claude') }).detect(),
    ).resolves.toEqual({ installed: true, formats: ['projects-jsonl'], warnings: [] });
    await expect(new ClaudeCodeAdapter({ root: join(FIXTURES, 'nope') }).detect()).resolves.toEqual(
      { installed: false, formats: [], warnings: [] },
    );
  });

  it('reading in two passes with a saved cursor equals reading once, wherever the cut falls', async () => {
    const whole = readFileSync(transcriptOf(join(FIXTURES, 'normal', 'claude')));
    const once = (await collect(join(FIXTURES, 'normal', 'claude'))).observations;
    expect(once.length).toBeGreaterThan(5);

    // Cut at every 61st byte: line ends, mid-line and mid-character cuts all occur.
    for (let cut = 1; cut < whole.length; cut += 61) {
      const root = copyCase('normal');
      const file = transcriptOf(root);
      writeFileSync(file, whole.subarray(0, cut));
      const first = await collect(root);
      appendFileSync(file, whole.subarray(cut));
      const second = await collect(root, first.cursor);
      const third = await collect(root, second.cursor);
      expect([...first.observations, ...second.observations], `cut at ${cut}`).toEqual(once);
      expect(third.observations).toEqual([]);
    }
  });

  it('stops before a half-written last line and reads it once it is complete', async () => {
    const root = copyCase('truncated');
    const file = transcriptOf(root);
    const first = await collect(root);
    const offset = JSON.parse(Object.values(first.cursor)[0] as string) as { o: number };
    expect(offset.o).toBeLessThan(readFileSync(file).length);

    appendFileSync(file, '"}]}}\n');
    const second = await collect(root, first.cursor);
    expect(second.observations).toEqual([]);
    const done = JSON.parse(Object.values(second.cursor)[0] as string) as { o: number };
    expect(done.o).toBe(readFileSync(file).length);
  });

  it('starts a file again when it is shorter than the saved offset', async () => {
    const root = copyCase('normal');
    const first = await collect(root);
    writeFileSync(transcriptOf(root), '');
    const second = await collect(root, first.cursor);
    expect(second.observations).toEqual([]);
    expect(JSON.parse(Object.values(second.cursor)[0] as string)).toMatchObject({ o: 0 });
  });

  it('gives every observation a stable, distinct source key', async () => {
    const all: Observation[] = [];
    for (const name of cases)
      all.push(...(await collect(join(FIXTURES, name, 'claude'))).observations);
    const keys = all.map((o) => JSON.stringify([o.type, ...o.sourceKey]));
    expect(new Set(keys).size).toBe(keys.length);
  });
});
