import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Harness } from '@fwcoach/contracts';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { normalize } from '../../normalize/normalizer.js';
import { applyPolicy, ContentLevel } from '../../policy/content-level.js';
import { DriftCounter } from './drift.js';
import { ClaudeCodeAdapter } from './index.js';

const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'fixtures', 'claude-code');
const cases = readdirSync(FIXTURES, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name);
const signal = new AbortController().signal;
const ctx = {
  harness: Harness.ClaudeCode,
  harnessVersion: null,
  agentVersion: '0.1.0',
  deviceId: 'dev_T',
};

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fwcoach-cc-'));
  temps.push(dir);
  return dir;
}

const PROJECT = '-home-dev-CANARY-dir-example-repo';
const NORMAL = join(FIXTURES, 'normal', 'claude', 'projects', PROJECT);
const NORMAL_FILE = '00000000-0000-4000-8000-0000000000c1.jsonl';

describe('privacy', () => {
  it.each(cases)('%s: no transcript text, path or tool input reaches an event', async (name) => {
    const root = join(FIXTURES, name, 'claude');
    const { observations } = await new ClaudeCodeAdapter({ root }).collect({
      since: undefined,
      signal,
    });
    const events = observations.map((o) => normalize(o, ctx));
    const sent = JSON.stringify(events);
    // Every text field, path and tool input in the fixtures contains CANARY.
    expect(sent).not.toContain('CANARY');
    expect(sent).not.toContain('/home/dev');
    for (const event of events) expect(applyPolicy(event, ContentLevel.L1).action).toBe('send');
  });

  it('sends unknown for a skill name that is free text or a path', async () => {
    const root = join(FIXTURES, 'skill', 'claude');
    const warn = vi.fn();
    const { observations } = await new ClaudeCodeAdapter({ root, logger: { warn } }).collect({
      since: undefined,
      signal,
    });
    const skills = observations
      .filter((o) => o.msg === 'skill invoked')
      .map((o) => o.data['artifact'] as { name: string; plugin?: string });
    expect(skills.map((s) => s.name)).toEqual(['example-plugin:review', 'unknown', 'unknown']);
    expect(skills.map((s) => s.plugin)).toEqual(['example-plugin', undefined, undefined]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ unsafeNames: 2 }),
      expect.any(String),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('CANARY');
  });

  it('would notice a leak: the fixtures do contain the marker', () => {
    expect(readFileSync(join(NORMAL, NORMAL_FILE), 'utf8')).toContain('CANARY');
  });
});

describe('format drift', () => {
  it('counts unknown record types and fields, warns once per name, and keeps parsing', async () => {
    const clean = await new ClaudeCodeAdapter({ root: join(FIXTURES, 'normal', 'claude') }).collect(
      {
        since: undefined,
        signal,
      },
    );

    const root = temp();
    const dir = join(root, 'projects', 'p');
    mkdirSync(dir, { recursive: true });
    const lines = readFileSync(join(NORMAL, NORMAL_FILE), 'utf8').trimEnd().split('\n');
    const drifted = lines.flatMap((line, i) => {
      const record = JSON.parse(line) as Record<string, unknown>;
      if (record['type'] === 'assistant') {
        const message = record['message'] as { usage: Record<string, unknown> };
        message.usage['future_tokens'] = 5;
      }
      if (i === 1) record['futureField'] = 'CANARY value';
      const extra = i === 3 ? ['{"type":"future-record","note":"CANARY"}', '{not json'] : [];
      return [...extra, JSON.stringify(record)];
    });
    writeFileSync(join(dir, NORMAL_FILE), `${drifted.join('\n')}\n`);

    const warn = vi.fn();
    const adapter = new ClaudeCodeAdapter({ root, logger: { warn } });
    const { observations } = await adapter.collect({ since: undefined, signal });

    expect(observations.map((o) => o.data)).toEqual(clean.observations.map((o) => o.data));
    expect(adapter.drift()).toEqual({
      unknownRecordTypes: 1,
      unknownFields: 7,
      unparsableLines: 1,
      namesDropped: 0,
      names: {
        'field:user.futureField': 1,
        'record:future-record': 1,
        'field:usage.future_tokens': 6,
      },
    });
    // Once per new drift name, plus one per-file count of the malformed line.
    expect(warn).toHaveBeenCalledTimes(4);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ malformed: 1 }),
      expect.any(String),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('CANARY');
  });

  it('reports no drift on the format it was written against', async () => {
    const adapter = new ClaudeCodeAdapter({ root: join(FIXTURES, 'subagent', 'claude') });
    await adapter.collect({ since: undefined, signal });
    expect(adapter.drift()).toEqual({
      unknownRecordTypes: 0,
      unknownFields: 0,
      unparsableLines: 0,
      namesDropped: 0,
      names: {},
    });
  });

  it('does not warn on the call-started record or toolResultWriteKind of 2.1.353', () => {
    const warn = vi.fn();
    const drift = new DriftCounter(warn);
    drift.check('call-started', ['type', 'sessionId', 'toolUseId', 'name', 'input']);
    drift.check('user', ['type', 'uuid', 'message', 'toolUseResult', 'toolResultWriteKind']);
    expect(drift.snapshot().names).toEqual({});
    expect(warn).not.toHaveBeenCalled();
  });

  it('knows the fields and record types of 2.1.295 to 2.1.353, and still flags an unknown one', async () => {
    const known = new ClaudeCodeAdapter({ root: join(FIXTURES, 'newer-fields', 'claude') });
    await known.collect({ since: undefined, signal });
    expect(known.drift().names).toEqual({});

    const file = '00000000-0000-4000-8000-0000000000c8.jsonl';
    const source = join(FIXTURES, 'newer-fields', 'claude', 'projects', PROJECT, file);
    const root = temp();
    mkdirSync(join(root, 'projects', 'p'), { recursive: true });
    const lines = readFileSync(source, 'utf8').trimEnd().split('\n');
    const drifted = lines.map((line) => {
      const record = JSON.parse(line) as Record<string, unknown>;
      if (record['subtype'] === 'compact_boundary') record['futureSystemField'] = 1;
      return JSON.stringify(record);
    });
    writeFileSync(join(root, 'projects', 'p', file), `${drifted.join('\n')}\n`);
    const warn = vi.fn();
    const adapter = new ClaudeCodeAdapter({ root, logger: { warn } });
    await adapter.collect({ since: undefined, signal });
    expect(adapter.drift().names).toEqual({ 'field:system.futureSystemField': 1 });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('never turns a transcript value into a drift name', () => {
    const warn = vi.fn();
    const drift = new DriftCounter(warn);
    drift.check('CANARY /Users/someone/secret', ['type']);
    drift.check('Assistant', ['type']);
    drift.check('x'.repeat(65), ['type']);
    drift.check(42, ['type']);
    drift.check('user', ['type', 'CANARY key with spaces', 'ok_key', '../CANARY']);
    expect(drift.snapshot().names).toEqual({
      'record:(other)': 3,
      'record:(none)': 1,
      'field:user.(other)': 2,
      'field:user.ok_key': 1,
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('CANARY');
  });

  it('counts names past the cap instead of dropping them silently', () => {
    const drift = new DriftCounter();
    for (let i = 0; i < 210; i++) drift.check(`future-${i}`, []);
    drift.check('future-205', []);
    const counts = drift.snapshot();
    expect(Object.keys(counts.names)).toHaveLength(200);
    expect(counts.namesDropped).toBe(11);
    expect(counts.unknownRecordTypes).toBe(211);
  });

  it('keeps counts cumulative across passes', async () => {
    const adapter = new ClaudeCodeAdapter({ root: join(FIXTURES, 'encoding', 'claude') });
    await adapter.collect({ since: undefined, signal });
    const first = adapter.drift();
    await adapter.collect({ since: undefined, signal });
    expect(adapter.drift().unparsableLines).toBe(first.unparsableLines * 2);
  });
});

/** 500 sessions, one in five with a subagent run. */
function corpus(): string {
  const root = temp();
  const text = readFileSync(join(NORMAL, NORMAL_FILE), 'utf8');
  const sub = join(FIXTURES, 'subagent', 'claude', 'projects', '-home-dev-CANARY-dir-example-repo');
  for (let i = 0; i < 500; i++) {
    const dir = join(root, 'projects', `p${i % 20}`);
    mkdirSync(dir, { recursive: true });
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    writeFileSync(join(dir, `${id}.jsonl`), text.replaceAll('0000000000c1', id.slice(-12)));
    if (i % 5 === 0)
      cpSync(join(sub, '00000000-0000-4000-8000-0000000000c2'), join(dir, id), {
        recursive: true,
      });
  }
  return root;
}

/**
 * Files just written sit in the OS page cache, so a timing taken right after
 * writing them measures memory, not the disk. This drops the cache first.
 * It needs root, which is why the timed test only runs on request.
 */
function dropPageCache(): void {
  try {
    if (process.platform === 'linux') {
      execFileSync('sync');
      writeFileSync('/proc/sys/vm/drop_caches', '3');
    } else if (process.platform === 'darwin') {
      execFileSync('purge');
    } else {
      throw new Error(`unsupported platform ${process.platform}`);
    }
  } catch (error) {
    throw new Error(
      'Could not drop the OS page cache, so the run would not be cold. Run with FWCOACH_PERF=1 as root on Linux, or under sudo on macOS.',
      { cause: error },
    );
  }
}

async function firstPass(root: string) {
  const adapter = new ClaudeCodeAdapter({ root });
  const { observations } = await adapter.collect({ since: undefined, signal });
  return observations.map((o) => normalize(o, ctx));
}

// Timings on shared CI runners under --coverage are noise, so CI only checks
// the corpus parses. The 2 second budget is checked on request:
//   sudo FWCOACH_PERF=1 pnpm vitest run --project unit quality
const PERF = process.env['FWCOACH_PERF'] === '1';

describe('performance', () => {
  it('parses 500 sessions with subagents on a first pass', { timeout: 60_000 }, async () => {
    const events = await firstPass(corpus());
    expect(events.length).toBeGreaterThan(500 * 10);
  });

  it.runIf(PERF)('parses 500 sessions in under 2 seconds from a cold cache', async () => {
    const root = corpus();
    dropPageCache();
    const started = performance.now();
    const events = await firstPass(root);
    const elapsed = performance.now() - started;
    expect(events.length).toBeGreaterThan(500 * 10);
    expect(elapsed).toBeLessThan(2000);
  });
});
