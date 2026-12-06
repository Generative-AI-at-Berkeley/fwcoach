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

const NORMAL = join(FIXTURES, 'normal', 'claude', 'projects', '-home-dev-CANARY-dir-example-repo');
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
      names: {},
    });
  });
});

describe('performance', () => {
  it('parses 500 sessions, with subagents, in under 2 seconds cold', async () => {
    const root = temp();
    const text = readFileSync(join(NORMAL, NORMAL_FILE), 'utf8');
    const sub = join(
      FIXTURES,
      'subagent',
      'claude',
      'projects',
      '-home-dev-CANARY-dir-example-repo',
    );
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

    const started = performance.now();
    const adapter = new ClaudeCodeAdapter({ root });
    const { observations } = await adapter.collect({ since: undefined, signal });
    const events = observations.map((o) => normalize(o, ctx));
    const elapsed = performance.now() - started;

    expect(events.length).toBeGreaterThan(500 * 10);
    expect(elapsed).toBeLessThan(2000);
  });
});
