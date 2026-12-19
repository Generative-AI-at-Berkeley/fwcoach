import { EventType } from '@fwcoach/contracts';
import { describe, expect, it } from 'vitest';

import { DriftCounter } from './drift.js';
import { freshState, parseLines } from './parser.js';

function parse(records: Record<string, unknown>[]) {
  const ctx = {
    sessionId: 's',
    scope: ['s'],
    agentType: () => undefined,
    drift: new DriftCounter(() => undefined),
  };
  return parseLines(
    records.map((r) => JSON.stringify(r)),
    freshState(),
    ctx,
  ).observations;
}

let n = 0;
const at = () => `2026-11-03T09:00:${String(n++ % 60).padStart(2, '0')}.000Z`;
const reply = (id: string, extra: Record<string, unknown> = {}) => ({
  type: 'assistant',
  uuid: `u-${id}`,
  timestamp: at(),
  message: { id, model: 'claude-example-1', usage: { input_tokens: 1, output_tokens: 2 } },
  ...extra,
});
const route = (provider: unknown) => ({
  type: 'api-request-route',
  provider,
  credential: 'CANARY',
});
const usages = (records: Record<string, unknown>[]) =>
  parse(records).filter((o) => o.type === EventType.TokenUsage);

describe('api-request-route', () => {
  it('stamps the provider on the responses after it, never the credential', () => {
    const out = usages([reply('m1'), route('customEndpoint'), reply('m2'), reply('m3')]);
    expect(out.map((o) => o.apiProvider)).toEqual([undefined, 'customEndpoint', 'customEndpoint']);
    expect(JSON.stringify(out)).not.toContain('CANARY');
  });

  it('clears the provider when the route says it was not recorded', () => {
    const out = usages([route('customEndpoint'), reply('m1'), route('unrecorded'), reply('m2')]);
    expect(out.map((o) => o.apiProvider)).toEqual(['customEndpoint', undefined]);
  });

  it('clears the provider when it is not a plain identifier', () => {
    const out = usages([route('customEndpoint'), route('CANARY some text'), reply('m1')]);
    expect(out[0]?.apiProvider).toBeUndefined();
  });
});

describe('token_usage', () => {
  it('carries isAbortedMidStream when the response records it', () => {
    const out = usages([reply('m1', { isAbortedMidStream: true }), reply('m2')]);
    expect(out.map((o) => o.abortedMidStream)).toEqual([true, undefined]);
  });
});

describe('sessionKind', () => {
  it('marks every event from a background session record', () => {
    const out = parse([
      reply('m1', { sessionKind: 'bg' }),
      { type: 'system', subtype: 'turn_duration', timestamp: at(), pendingBackgroundAgentCount: 1 },
    ]);
    expect(out.map((o) => [o.type, o.sessionKind])).toEqual([
      [EventType.SessionStart, 'background'],
      [EventType.TokenUsage, 'background'],
      [EventType.TurnCompleted, undefined],
    ]);
  });

  it('leaves out a session kind it does not know', () => {
    const out = parse([reply('m1', { sessionKind: 'CANARY' })]);
    expect(out.every((o) => o.sessionKind === undefined)).toBe(true);
  });
});

describe('api errors', () => {
  it('makes an api_error, and no token_usage, for a synthetic error reply', () => {
    const out = parse([
      reply('m1', {
        message: { id: 'm1', model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } },
        isApiErrorMessage: true,
        apiErrorStatus: 529,
        apiErrorType: 'overloaded_error',
      }),
    ]);
    expect(out.map((o) => o.type)).toEqual([EventType.SessionStart, EventType.ApiError]);
    expect(out[1]?.data).toEqual({ error: { status: 529, type: 'overloaded_error' } });
  });

  it('skips a system record without a timestamp', () => {
    const out = parse([{ type: 'system', subtype: 'compact_boundary', compactMetadata: {} }]);
    expect(out).toEqual([]);
  });
});
