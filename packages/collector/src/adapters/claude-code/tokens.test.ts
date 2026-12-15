import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { EventType, GenerationStatus, Harness, type TelemetryEvent } from '@fwcoach/contracts';
import { describe, expect, it } from 'vitest';

import { normalize } from '../../normalize/normalizer.js';
import { ClaudeCodeAdapter } from './index.js';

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

// Reconciliation helpers. Only these tests use them, so they live here and are never built.
const CLASSES = ['input', 'output', 'cache_read', 'cache_write'] as const;
type TokenClass = (typeof CLASSES)[number];
type TokenTotals = Record<TokenClass, number>;

const zero = (): TokenTotals => ({ input: 0, output: 0, cache_read: 0, cache_write: 0 });

/**
 * Token totals per session from token_usage events. A Claude Code parent
 * transcript does not include its subagents' usage (docs/formats/claude-code.md),
 * so each subagent's tokens are added to its parent's session here. An
 * orphan has no parent and keeps its own session.
 */
function sessionTotals(events: readonly TelemetryEvent[]): Map<string, TokenTotals> {
  const totals = new Map<string, TokenTotals>();
  for (const event of events) {
    if (event.event_type !== EventType.TokenUsage) continue;
    const session = event.ext.fwcoach?.parent_session_id ?? event.session.session_id;
    if (session === null) continue;
    const sum = totals.get(session) ?? zero();
    for (const name of CLASSES) sum[name] += event.data.tokens[name] ?? 0;
    totals.set(session, sum);
  }
  return totals;
}

// cost-state names for the same classes.
const COST_STATE: Record<TokenClass, string> = {
  input: 'inputTokens',
  output: 'outputTokens',
  cache_read: 'cacheReadInputTokens',
  cache_write: 'cacheCreationInputTokens',
};

/**
 * Claude Code's own count for one process, from a `cost-state` record,
 * summed over models. It also counts side requests that are in no
 * transcript, so it can only confirm sessions that made none.
 */
function costStateTotals(record: unknown): TokenTotals | null {
  const usage = (record as { modelUsage?: unknown } | null)?.modelUsage;
  if (typeof usage !== 'object' || usage === null) return null;
  const sum = zero();
  for (const model of Object.values(usage as Record<string, Record<string, unknown>>)) {
    for (const name of CLASSES) {
      const value = model[COST_STATE[name]];
      if (typeof value === 'number') sum[name] += value;
    }
  }
  return sum;
}

interface Reconciliation {
  ok: boolean;
  classes: Record<TokenClass, { expected: number; actual: number; diffPct: number }>;
  /** One line per class out of tolerance, saying by how much. */
  problems: string[];
}

/** Compares counted totals with an independent count, class by class. */
function reconcile(actual: TokenTotals, expected: TokenTotals, tolerance = 0.01): Reconciliation {
  const classes = {} as Reconciliation['classes'];
  const problems: string[] = [];
  for (const name of CLASSES) {
    const diff = Math.abs(actual[name] - expected[name]);
    const diffPct = expected[name] === 0 ? (diff === 0 ? 0 : Infinity) : diff / expected[name];
    classes[name] = { expected: expected[name], actual: actual[name], diffPct };
    if (diffPct > tolerance) {
      problems.push(
        `${name} off by ${(diffPct * 100).toFixed(2)}%: counted ${actual[name]}, expected ${expected[name]}`,
      );
    }
  }
  return { ok: problems.length === 0, classes, problems };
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

  it('takes loop_count from usage.iterations', async () => {
    const usage = ofType(await events('normal'), EventType.TokenUsage);
    expect(usage.map((e) => e.data.generation.loop_count)).toEqual([1, 1, 2, 1]);
  });

  it('makes no token_usage for a <synthetic> reply, which sent no request', async () => {
    const usage = ofType(await events('missing-usage'), EventType.TokenUsage);
    expect(usage.map((e) => e.data.generation.id)).not.toContain('msg_53');
    expect(usage.every((e) => e.model.name !== '<synthetic>')).toBe(true);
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
  // Per case: every session the case must produce, with its hand-checked totals.
  const handChecked = JSON.parse(readFileSync(join(FIXTURES, 'tokens.json'), 'utf8')) as Record<
    string,
    Record<string, TokenTotals>
  >;

  it('has hand-checked totals for every case', () => {
    expect(Object.keys(handChecked).sort()).toEqual([...cases].sort());
  });

  it.each(cases)('%s produces exactly the hand-checked sessions, within 1%%', async (name) => {
    const expected = handChecked[name] ?? {};
    const produced = sessionTotals(await events(name));
    // A regression that drops a whole session fails here, not just one that miscounts.
    expect([...produced.keys()].sort()).toEqual(Object.keys(expected).sort());
    for (const [session, totals] of produced) {
      expect(reconcile(totals, expected[session] as TokenTotals).problems, session).toEqual([]);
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
