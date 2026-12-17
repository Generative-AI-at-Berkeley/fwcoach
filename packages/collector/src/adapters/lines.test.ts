import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { fingerprint, type LineChunk, readCompleteLines } from './lines.js';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function file(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'fwcoach-lines-'));
  temps.push(dir);
  const path = join(dir, 't.jsonl');
  writeFileSync(path, content);
  return path;
}

async function all(path: string, chunk: number, maxLine?: number) {
  const chunks: LineChunk[] = [];
  for await (const c of readCompleteLines(path, 0, chunk, maxLine)) chunks.push(c);
  return chunks;
}

describe('readCompleteLines', () => {
  it('never decodes a character split by a chunk boundary', async () => {
    const path = file('é日🙂\n日本\n');
    for (const chunk of [1, 2, 3, 4, 5]) {
      const lines = (await all(path, chunk)).flatMap((c) => c.lines);
      expect(lines.join('|'), `chunk ${chunk}`).toBe('é日🙂|日本');
    }
  });

  it('stops at the last newline', async () => {
    const chunks = await all(file('a\nb\npartial'), 2);
    expect(chunks.flatMap((c) => c.lines)).toEqual(['a', 'b']);
    expect(chunks.at(-1)?.end).toBe(4);
  });

  it('skips a line over the limit without decoding it, and counts it', async () => {
    const path = file(`a\n${'x'.repeat(50)}\nb\n`);
    const chunks = await all(path, 4, 10);
    expect(chunks.flatMap((c) => c.lines)).toEqual(['a', 'b']);
    expect(chunks.reduce((n, c) => n + c.oversized, 0)).toBe(1);
    expect(chunks.at(-1)?.end).toBe(55);
  });

  it('reports an oversized last line once it ends', async () => {
    const chunks = await all(file(`a\n${'x'.repeat(50)}\n`), 4, 10);
    expect(chunks.reduce((n, c) => n + c.oversized, 0)).toBe(1);
    expect(chunks.at(-1)?.end).toBe(53);
  });

  it('does not move past an oversized line that is still being written', async () => {
    const chunks = await all(file(`a\n${'x'.repeat(50)}`), 4, 10);
    expect(chunks.reduce((n, c) => n + c.oversized, 0)).toBe(0);
    expect(chunks.at(-1)?.end).toBe(2);
  });
});

describe('fingerprint', () => {
  it('only covers the bytes already consumed, so appending keeps it', async () => {
    const path = file('{"uuid":"a"}\n');
    const before = await fingerprint(path, 13);
    writeFileSync(path, '{"uuid":"a"}\n{"uuid":"b"}\n');
    expect(await fingerprint(path, 13)).toBe(before);
  });

  it('changes when the start of the file changes', async () => {
    const path = file('{"uuid":"a"}\n');
    const before = await fingerprint(path, 13);
    writeFileSync(path, '{"uuid":"z"}\n');
    expect(await fingerprint(path, 13)).not.toBe(before);
  });
});
