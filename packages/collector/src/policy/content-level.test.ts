import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { TelemetryEvent } from '@fwcoach/contracts';
import { describe, expect, it } from 'vitest';

import { applyPolicy, findContent } from './content-level.js';

const require = createRequire(import.meta.url);
const fixture = TelemetryEvent.parse(
  JSON.parse(
    readFileSync(require.resolve('@fwcoach/contracts/fixtures/v2/agent_invoked.json'), 'utf8'),
  ),
);

describe('applyPolicy', () => {
  it('removes a prompt field, at any level', () => {
    const leaky = {
      ...fixture,
      data: { ...fixture.data, prompt: 'secret plan' },
    } as TelemetryEvent;
    for (const level of ['L0', 'L1'] as const) {
      const result = applyPolicy(leaky, level);
      expect(result.action).toBe('send');
      expect(result.action === 'send' && result.event.data).not.toHaveProperty('prompt');
    }
  });

  it('never sends the msg an adapter wrote', () => {
    const leaky = { ...fixture, msg: '/Users/someone/secret.txt' };
    const result = applyPolicy(leaky, 'L1');
    expect(result.action === 'send' && result.event.msg).toBe('agent_invoked');
  });

  // `input` is a content key elsewhere, but here it holds a token count.
  it.each(['L0', 'L1'] as const)('sends token counts intact at %s', (level) => {
    const tokens = { input: 1200, output: 340, cache_read: 9000, cache_write: 50, total: 10590 };
    const usage = {
      ...fixture,
      event_type: 'token_usage',
      data: { generation: { id: 'gen-1', loop_count: 1, status: 'completed' }, tokens },
    } as TelemetryEvent;
    const result = applyPolicy(usage, level);
    expect(result.action === 'send' && result.event.data).toEqual({ ...usage.data, tokens });
  });

  it('refuses L2 until it is built and reviewed', () => {
    expect(applyPolicy(fixture, 'L2').action).toBe('drop');
  });
});

describe('findContent', () => {
  it('finds nested keys inside arrays', () => {
    expect(findContent({ a: [{ b: { file_path: 'x' } }] })).toEqual(['$.a[0].b.file_path']);
  });

  it('matches key spellings across harnesses', () => {
    expect(findContent({ filePath: 'x', OLD_STRING: 'y', 'tool-input': {} })).toHaveLength(3);
  });

  it('flags path-like values under innocent keys', () => {
    expect(findContent({ target: '/Users/someone/app/main.ts' })).toHaveLength(1);
    expect(findContent({ target: 'C:\\work\\app' })).toHaveLength(1);
  });

  it('leaves ordinary values alone', () => {
    expect(findContent({ name: 'Read', duration_ms: 12, ok: true })).toEqual([]);
  });
});
