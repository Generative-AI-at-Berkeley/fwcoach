import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { EventType, GenerationStatus, Harness, type TelemetryEvent } from '@fwcoach/contracts';
import { describe, expect, it } from 'vitest';

import { normalize } from '../../normalize/normalizer.js';
import { ClaudeCodeAdapter } from './index.js';
import { costStateTotals, reconcile, sessionTotals, type TokenTotals } from './reconcile.js';

const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'fixtures', 'claude-code');
const cases = readdirSync(FIXTURES, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name);
const ctx = {
  harness: Harness.ClaudeCode,
  harnessVersion: null,
  agentVersion: '0.1.0',
  deviceId: 'dev_T',
};

async function events(name: string): Promise<TelemetryEvent[]> {
  const root = join(FIXTURES, name, 'claude');
  const { observations } = await new ClaudeCodeAdapter({ root }).collect({
    since: undefined,
    signal: new AbortController().signal,
  });
  return observations.map((o) => normalize(o, ctx));
}

const ofType = <T extends TelemetryEvent['event_type']>(all: TelemetryEvent[], type: T) =>
  all.filter((e): e is Extract<TelemetryEvent, { event_type: T }> => e.event_type === type);

describe('token usage', () => {
  it('maps the four classes separately, once per response', async () => {
    const usage = ofType(await events('normal'), EventType.TokenUsage);
    expect(usage.map((e) => e.data.generation.id)).toEqual([
      'msg_01',
      'msg_02',
      'msg_03',
      'msg_04',
    ]);
    expect(usage[0]?.data.tokens).toEqual({
      input: 3,
      output: 120,
      cache_read: 0,
      cache_write: 9000,
    });
  });

  it('marks a response without usage as no-data, with no token counts, never zero', async () => {
    const [missing] = ofType(await events('missing-usage'), EventType.TokenUsage);
    expect(missing?.data.generation.status).toBe(GenerationStatus.NoData);
    expect(missing?.data.tokens).toEqual({});
  });
});

describe('subagents', () => {
  it('rolls subagent events into the parent session with the link set', async () => {
    const sub = (await events('subagent')).filter((e) => e.ext.fwcoach?.is_subagent === true);
    expect(sub.length).toBeGreaterThan(0);
    for (const event of sub) {
      expect(event.session.session_id).toBe('00000000-0000-4000-8000-0000000000c2');
      expect(event.ext.fwcoach).toEqual({
        is_subagent: true,
        parent_session_id: '00000000-0000-4000-8000-0000000000c2',
        subagent_id: 'a0123456789abcdef',
      });
    }
  });

  it('makes an orphan its own flagged session, never merged into the parent it names', async () => {
    const all = await events('orphan');
    expect(all[0]?.event_type).toBe(EventType.SessionStart);
    for (const event of all) {
      expect(event.session.session_id).not.toBe('00000000-0000-4000-8000-0000000000c3');
      expect(event.ext.fwcoach).toMatchObject({ orphan: true, is_subagent: true });
      expect(event.ext.fwcoach).not.toHaveProperty('parent_session_id');
    }
  });
});

describe('token reconciliation', () => {
  const handChecked = JSON.parse(readFileSync(join(FIXTURES, 'tokens.json'), 'utf8')) as Record<
    string,
    TokenTotals
  >;

  it.each(cases)('%s matches the hand-checked totals within 1%%', async (name) => {
    for (const [session, totals] of sessionTotals(await events(name))) {
      const expected = handChecked[session];
      expect(expected, `no hand-checked totals for ${session}`).toBeDefined();
      const result = reconcile(totals, expected as TokenTotals);
      expect(result.problems).toEqual([]);
    }
  });

  it.each(['normal', 'subagent'])('%s matches Claude Code cost-state', async (name) => {
    const project = join(FIXTURES, name, 'claude', 'projects');
    const dir = join(project, readdirSync(project)[0] as string);
    const file = readdirSync(dir).find((f) => f.endsWith('.jsonl')) as string;
    const records = readFileSync(join(dir, file), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as unknown);
    const cost = costStateTotals(
      records.findLast((r) => (r as { type?: string }).type === 'cost-state'),
    );
    const [counted] = [...sessionTotals(await events(name)).values()];
    expect(reconcile(counted as TokenTotals, cost as TokenTotals).ok).toBe(true);
  });

  it('reports by how much a class is off', () => {
    const expected = { input: 100, output: 100, cache_read: 1000, cache_write: 0 };
    const result = reconcile(
      { input: 100, output: 100.5, cache_read: 1030, cache_write: 0 },
      expected,
    );
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual(['cache_read off by 3.00%: counted 1030, expected 1000']);
    expect(result.classes.output.diffPct).toBeCloseTo(0.005);
  });
});
