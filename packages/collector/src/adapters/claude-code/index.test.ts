import {
  appendFileSync,
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EventType, Harness } from '@fwcoach/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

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

async function collect(root: string, since?: Cursor, chunkBytes?: number) {
  return new ClaudeCodeAdapter({ root, ...(chunkBytes && { chunkBytes }) }).collect({
    since,
    signal,
  });
}

function fakeLogger() {
  const warn = vi.fn<(fields: object, msg: string) => void>();
  return { warn, logger: { warn } as never };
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

  function emptyRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), 'fwcoach-cc-'));
    temps.push(dir);
    return dir;
  }

  /** Every entry under `root` with its mode, size and times, sorted by path. */
  function snapshot(root: string): string[] {
    return readdirSync(root, { recursive: true, encoding: 'utf8' })
      .sort()
      .map((entry) => {
        const s = statSync(join(root, entry));
        return `${entry} ${String(s.mode)} ${String(s.size)} ${String(s.mtimeMs)} ${String(s.ctimeMs)}`;
      });
  }

  function chmodTree(root: string, file: number, dir: number): void {
    for (const entry of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      const path = join(root, entry);
      chmodSync(path, statSync(path).isDirectory() ? dir : file);
    }
    chmodSync(root, dir);
  }

  it.each(cases)('%s: reads a read-only ~/.claude and changes nothing in it', async (name) => {
    const root = copyCase(name);
    chmodTree(root, 0o444, 0o555);
    try {
      const before = snapshot(root);
      const first = await collect(root);
      await collect(root, first.cursor);
      expect(snapshot(root)).toEqual(before);
      expect(first.observations).toEqual(
        (await collect(join(FIXTURES, name, 'claude'))).observations,
      );
    } finally {
      chmodTree(root, 0o644, 0o755);
    }
  });

  it('detects an install by its projects folder', async () => {
    await expect(
      new ClaudeCodeAdapter({ root: join(FIXTURES, 'normal', 'claude') }).detect(),
    ).resolves.toEqual({ installed: true, formats: ['projects-jsonl'], warnings: [] });
    await expect(new ClaudeCodeAdapter({ root: join(FIXTURES, 'nope') }).detect()).resolves.toEqual(
      { installed: false, formats: [], warnings: [] },
    );
  });

  it('reports no format and no warning for an empty projects folder', async () => {
    const root = emptyRoot();
    mkdirSync(join(root, 'projects'));
    await expect(new ClaudeCodeAdapter({ root }).detect()).resolves.toEqual({
      installed: true,
      formats: [],
      warnings: [],
    });
  });

  it('warns on a projects folder in a layout it does not know', async () => {
    const root = emptyRoot();
    mkdirSync(join(root, 'projects', 'some-project', 'sessions'), { recursive: true });
    writeFileSync(join(root, 'projects', 'some-project', 'sessions', 'a.db'), '');
    const { warn, logger } = fakeLogger();
    const result = await new ClaudeCodeAdapter({ root, logger }).detect();
    expect(result.installed).toBe(true);
    expect(result.formats).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('not in the known layout');
    expect(warn).toHaveBeenCalledOnce();
  });

  it.each(cases)('%s reads the same in tiny chunks as in one', async (name) => {
    const root = join(FIXTURES, name, 'claude');
    const once = (await collect(root)).observations;
    for (const chunkBytes of [1, 3, 7, 64]) {
      expect((await collect(root, undefined, chunkBytes)).observations, `${chunkBytes}`).toEqual(
        once,
      );
    }
  });

  it('a cut inside a multi-byte character or between \\r and \\n changes nothing', async () => {
    const whole = readFileSync(transcriptOf(join(FIXTURES, 'encoding', 'claude')));
    // More bytes than characters: the fixture has multi-byte characters to cut through.
    expect(whole.length).toBeGreaterThan(whole.toString('utf8').length);
    const once = (await collect(join(FIXTURES, 'encoding', 'claude'))).observations;
    // Every cut inside a character or between \r and \n, plus a spread of the rest.
    const cuts = [...whole.keys()].filter(
      (i) =>
        i > 0 &&
        ((whole[i] as number) >= 0x80 ||
          whole[i] === 0x0a ||
          whole[i - 1] === 0x0a ||
          i % 41 === 0),
    );
    expect(cuts.length).toBeGreaterThan(40);
    for (const cut of cuts) {
      const root = copyCase('encoding');
      const file = transcriptOf(root);
      writeFileSync(file, whole.subarray(0, cut));
      const first = await collect(root, undefined, 5);
      appendFileSync(file, whole.subarray(cut));
      const second = await collect(root, first.cursor, 5);
      expect([...first.observations, ...second.observations], `cut at ${cut}`).toEqual(once);
    }
  });

  it('decodes non-ASCII folder names whole', async () => {
    const { observations } = await collect(join(FIXTURES, 'encoding', 'claude'), undefined, 1);
    expect(new Set(observations.map((o) => o.repoName))).toEqual(new Set(['café-日本']));
  });

  it('reads CRLF line endings the same as LF', async () => {
    const root = copyCase('encoding');
    const crlf = (await collect(root)).observations;
    const file = transcriptOf(root);
    expect(readFileSync(file, 'utf8')).toContain('\r\n');
    writeFileSync(file, readFileSync(file, 'utf8').replaceAll('\r\n', '\n'));
    expect((await collect(root)).observations).toEqual(crlf);
  });

  it('counts malformed lines and warns once per file per pass, with no content', async () => {
    const root = copyCase('encoding');
    const { warn, logger } = fakeLogger();
    const adapter = new ClaudeCodeAdapter({ root, logger, chunkBytes: 7 });
    const first = await adapter.collect({ since: undefined, signal });
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toMatchObject({ malformed: 2 });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('CANARY');

    // Nothing new: no second warning for lines already counted.
    await adapter.collect({ since: first.cursor, signal });
    expect(warn).toHaveBeenCalledOnce();
  });

  it('makes one sessionEnd when a process writes its exit record twice', async () => {
    const { observations } = await collect(join(FIXTURES, 'encoding', 'claude'));
    expect(observations.filter((o) => o.type === 'sessionEnd')).toHaveLength(1);
  });

  function metaOf(root: string): string {
    const project = join(root, 'projects', readdirSync(join(root, 'projects'))[0] as string);
    const session = readdirSync(project).find((f) => !f.endsWith('.jsonl')) as string;
    const runs = join(project, session, 'subagents');
    return join(runs, readdirSync(runs).find((f) => f.endsWith('.meta.json')) as string);
  }

  function agentEvents(observations: Observation[]) {
    return observations.filter((o) => o.type === 'agent_invoked');
  }

  it('holds a transcript while a subagent meta.json is half written, then resolves it', async () => {
    const root = copyCase('subagent');
    const meta = metaOf(root);
    const whole = readFileSync(meta, 'utf8');
    writeFileSync(meta, whole.slice(0, 20));

    const held = await collect(root);
    expect(held.observations).toEqual([]);
    expect(JSON.parse(Object.values(held.cursor)[0] as string)).toMatchObject({ o: 0, w: 1 });

    writeFileSync(meta, whole);
    const next = await collect(root, held.cursor);
    expect(next.observations).toEqual(
      (await collect(join(FIXTURES, 'subagent', 'claude'))).observations,
    );
    expect(agentEvents(next.observations)[0]?.data['artifact']).toMatchObject({
      name: 'general-purpose',
      resolved: true,
    });
  });

  it('stops holding a transcript after a few passes when meta.json never parses', async () => {
    const root = copyCase('subagent');
    writeFileSync(metaOf(root), '{"agentType": "CANARY');
    let cursor: Cursor | undefined;
    let observations: Observation[] = [];
    for (let pass = 0; pass < 10 && observations.length === 0; pass += 1) {
      ({ cursor, observations } = await collect(root, cursor));
    }
    expect(observations.length).toBeGreaterThan(0);
    expect(agentEvents(observations)[0]?.data['artifact']).toMatchObject({
      name: 'unknown',
      resolved: false,
    });
    expect(JSON.stringify(observations)).not.toContain('CANARY');
  });

  it('reads new lines at once after the holds run out on a meta.json that never parses', async () => {
    const root = copyCase('subagent');
    writeFileSync(metaOf(root), '{"agentType": "CANARY');
    let cursor: Cursor | undefined;
    let observations: Observation[] = [];
    for (let pass = 0; pass < 10 && observations.length === 0; pass += 1) {
      ({ cursor, observations } = await collect(root, cursor));
    }
    expect(observations.length).toBeGreaterThan(0);

    const exit = JSON.stringify({ type: 'cost-state', startTime: 999, totalDuration: 1000 });
    appendFileSync(transcriptOf(root), `${exit}\n`);
    const next = await collect(root, cursor);
    expect(next.observations.map((o) => o.type)).toEqual([EventType.SessionEnd]);
    expect(JSON.parse(Object.values(next.cursor)[0] as string)).toMatchObject({ w: 5 });
  });

  it('forgets pending tool calls at a process exit', async () => {
    const root = copyCase('normal');
    const file = transcriptOf(root);
    const exit = JSON.stringify({ type: 'cost-state', startTime: 1, totalDuration: 1 });
    const call = (id: string, ts: string) =>
      JSON.stringify({
        type: 'assistant',
        uuid: `u-${id}`,
        timestamp: ts,
        message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name: 'Read', input: {} }] },
      });
    appendFileSync(file, `${call('dangling', '2026-11-02T10:10:00.000Z')}\n${exit}\n`);
    const { cursor } = await collect(root);
    expect(JSON.parse(Object.values(cursor)[0] as string)).toMatchObject({ p: {} });
  });

  it('starts a file again when it was replaced by one of the same size', async () => {
    const root = copyCase('normal');
    const file = transcriptOf(root);
    const first = await collect(root);
    const original = readFileSync(file, 'utf8');
    // Same length, different first record: a restored or synced copy of another file.
    const replaced = original.replace(
      '10000000-0000-4000-8000-0000000000',
      '10000000-0000-4000-8000-9999999999',
    );
    expect(replaced).not.toBe(original);
    expect(Buffer.byteLength(replaced)).toBe(Buffer.byteLength(original));
    writeFileSync(file, replaced);
    const second = await collect(root, first.cursor);
    expect(second.observations).toEqual((await collect(root)).observations);
    expect(second.observations.length).toBeGreaterThan(0);
  });

  it('starts a file again when it was replaced by a bigger one', async () => {
    const root = copyCase('normal');
    const file = transcriptOf(root);
    const first = await collect(root);
    const other = readFileSync(transcriptOf(join(FIXTURES, 'encoding', 'claude')));
    writeFileSync(file, Buffer.concat([other, other, other, other, other, other]));
    const second = await collect(root, first.cursor);
    expect(second.observations).toEqual((await collect(root)).observations);
  });

  it('keeps reading a file that only grew', async () => {
    const root = copyCase('normal');
    const file = transcriptOf(root);
    const whole = readFileSync(file);
    writeFileSync(file, whole.subarray(0, whole.indexOf(0x0a) + 1));
    const first = await collect(root);
    appendFileSync(file, whole.subarray(whole.indexOf(0x0a) + 1));
    const second = await collect(root, first.cursor);
    expect([...first.observations, ...second.observations]).toEqual(
      (await collect(root)).observations,
    );
  });

  it.skipIf(process.getuid?.() === 0)(
    'logs the error code and keeps the cursor when a transcript cannot be read',
    async () => {
      const root = copyCase('normal');
      const file = transcriptOf(root);
      const first = await collect(root);
      appendFileSync(file, readFileSync(file));
      chmodSync(file, 0o000);
      const { warn, logger } = fakeLogger();
      try {
        const second = await new ClaudeCodeAdapter({ root, logger }).collect({
          since: first.cursor,
          signal,
        });
        expect(second.cursor).toEqual(first.cursor);
        expect(second.observations).toEqual([]);
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({ code: 'EACCES' }),
          expect.any(String),
        );
        expect(JSON.stringify(warn.mock.calls)).not.toContain(root);
      } finally {
        chmodSync(file, 0o644);
      }
    },
  );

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

  it('stops near maxObservations and resumes where it stopped, equal to reading once', async () => {
    const root = join(FIXTURES, 'subagent', 'claude');
    const once = (await collect(root)).observations;
    const read: Observation[] = [];
    let since: Cursor | undefined;
    for (let pass = 0; pass < 50; pass++) {
      // Small chunks, so the limit can stop a file part way.
      const next = await new ClaudeCodeAdapter({ root, chunkBytes: 512 }).collect({
        since,
        signal,
        maxObservations: 1,
      });
      if (next.observations.length === 0) break;
      read.push(...next.observations);
      since = next.cursor;
    }
    expect(read).toEqual(once);

    // A full buffer reads nothing and moves no cursor.
    const held = await new ClaudeCodeAdapter({ root }).collect({
      since: undefined,
      signal,
      maxObservations: 0,
    });
    expect(held).toEqual({ observations: [], cursor: {} });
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
