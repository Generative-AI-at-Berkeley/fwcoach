import { describe, expect, it, vi } from 'vitest';

import type { Observation } from '../types.js';
import type { Base, Pending } from './record.js';
import { MAX_PENDING, onAssistant, onUser } from './tools.js';

const base: Base = (type, msg, ...key) => ({
  type,
  msg,
  occurredAt: '2026-11-02T10:00:05.000Z',
  sourceKey: ['s', ...key],
  session: { sessionId: 's' },
});
const noAgent = () => undefined;
const AT = '2026-11-02T10:00:05.000Z';

function run(
  result: Record<string, unknown>,
  call = ['Agent', '2026-11-02T10:00:00.000Z'],
  block: Record<string, unknown> = {},
) {
  const pending: Pending = {};
  onAssistant(
    [{ type: 'tool_use', id: 't1', name: call[0], input: {} }],
    call[1] as string,
    pending,
  );
  const resultBlock = { type: 'tool_result', tool_use_id: 't1', content: 'x', ...block };
  return onUser(result, [resultBlock], AT, pending, noAgent, base);
}

function typed(content: string, rec: Record<string, unknown> = {}) {
  const onUnsafe = vi.fn();
  return { events: onUser(rec, content, AT, {}, noAgent, base, onUnsafe), onUnsafe };
}

describe('onUser', () => {
  it('ignores a prompt that mentions a command tag without starting with one', () => {
    expect(typed('see <command-name>/x</command-name>').events).toEqual([]);
  });

  it('reads a plain or plugin command name', () => {
    const { events } = typed('<command-name>/acme-plugin:review.v2</command-name>');
    expect(events[0]?.data['artifact']).toMatchObject({
      name: 'acme-plugin:review.v2',
      plugin: 'acme-plugin',
    });
  });

  it.each([
    '<command-name>/Users/someone/CANARY</command-name>',
    '<command-name>../CANARY/x</command-name>',
    '<command-name>/review CANARY text</command-name>',
    '<command-name>C:\\CANARY</command-name>',
  ])('skips a command name that is not a plain name: %s', (content) => {
    const { events, onUnsafe } = typed(content);
    expect(events).toEqual([]);
    expect(onUnsafe).toHaveBeenCalledOnce();
  });

  it('skips a meta prompt that starts with a command tag', () => {
    const { events, onUnsafe } = typed('<command-name>/review</command-name>', { isMeta: true });
    expect(events).toEqual([]);
    expect(onUnsafe).not.toHaveBeenCalled();
  });

  it('skips a result whose call it never saw', () => {
    const block = { type: 'tool_result', tool_use_id: 'gone', content: 'x' };
    expect(onUser({}, [block], AT, {}, noAgent, base)).toEqual([]);
  });

  it('leaves out the subagent block for a background agent', () => {
    const [event] = run({
      toolUseResult: { agentId: 'a1', isAsync: true, status: 'async_launched' },
    });
    expect(event?.data).not.toHaveProperty('subagent');
  });

  it('marks an agent whose meta.json cannot be read as unresolved', () => {
    const [event] = run({ toolUseResult: { agentId: 'a1', status: 'completed' } });
    expect((event as Observation).data['artifact']).toMatchObject({ resolved: false });
  });

  it('refuses a tool name, agent type or agent status that is not a plain name', () => {
    const pending: Pending = {};
    onAssistant(
      [
        { type: 'tool_use', id: 't1', name: 'run CANARY now', input: {} },
        { type: 'tool_use', id: 't2', name: 'Agent', input: {} },
      ],
      '2026-11-02T10:00:00.000Z',
      pending,
    );
    const onUnsafe = vi.fn();
    const events = onUser(
      { toolUseResult: { agentId: 'a1', status: 'stopped: CANARY' } },
      [
        { type: 'tool_result', tool_use_id: 't1', content: 'x' },
        { type: 'tool_result', tool_use_id: 't2', content: 'x' },
      ],
      AT,
      pending,
      () => '/home/CANARY/agent',
      base,
      onUnsafe,
    );
    expect(JSON.stringify(events)).not.toContain('CANARY');
    expect(events[0]?.data['tool']).toEqual({ name: 'unknown', duration_ms: 5000 });
    expect(events[1]?.data['artifact']).toMatchObject({ name: 'unknown', resolved: false });
    expect(events[1]?.data['subagent']).toBeUndefined();
    expect(onUnsafe).toHaveBeenCalledTimes(3);
  });

  it('treats the Task tool, the pre-2.x name, as an agent call', () => {
    const [event] = run({ toolUseResult: { agentId: 'a1', status: 'completed' } }, [
      'Task',
      '2026-11-02T10:00:00.000Z',
    ]);
    expect(event?.type).toBe('agent_invoked');
    expect(event?.data['tool']).toEqual({ name: 'Task' });
  });

  it('turns a failed result into tool_failed without reading its text', () => {
    const [event] = run(
      { toolUseResult: 'Error: /secret/path' },
      ['Read', '2026-11-02T10:00:00.000Z'],
      { is_error: true, content: 'Error: /secret/path' },
    );
    expect(event?.type).toBe('tool_failed');
    expect(JSON.stringify(event)).not.toContain('secret');
    // Claude Code records no reason or interrupt flag on a failure, so neither is made up.
    expect(event?.data['tool']).toEqual({ name: 'Read', duration_ms: 5000 });
  });

  it('maps an interrupted Bash result to failure_type interrupt', () => {
    const [event] = run({ toolUseResult: { interrupted: true, stdout: 'CANARY' } }, [
      'Bash',
      '2026-11-02T10:00:00.000Z',
    ]);
    expect(event?.type).toBe('tool_failed');
    expect(event?.data['tool']).toEqual({
      name: 'Bash',
      failure_type: 'interrupt',
      is_interrupt: true,
      duration_ms: 5000,
    });
  });

  it('maps interruptedBySendNow on any failed tool to failure_type interrupt', () => {
    const [event] = run(
      { toolUseResult: 'CANARY error text', interruptedBySendNow: true },
      ['Read', '2026-11-02T10:00:00.000Z'],
      { is_error: true },
    );
    expect(event?.data['tool']).toEqual({
      name: 'Read',
      failure_type: 'interrupt',
      is_interrupt: true,
      duration_ms: 5000,
    });
  });

  it('maps a denied call to failure_type denied with its kind and before_run', () => {
    const [event] = run(
      { toolUseResult: 'CANARY', toolDenialKind: 'user-rejected', toolDenialBeforeRun: true },
      ['Bash', '2026-11-02T10:00:00.000Z'],
      { is_error: true },
    );
    expect(event?.type).toBe('tool_failed');
    expect(event?.data['tool']).toEqual({
      name: 'Bash',
      failure_type: 'denied',
      duration_ms: 5000,
    });
    expect(event?.denial).toEqual({ kind: 'user-rejected', before_run: true });
    expect(JSON.stringify(event)).not.toContain('CANARY');
  });

  it('leaves out a denial kind it does not know, and still marks the call denied', () => {
    const [event] = run({ toolUseResult: 'CANARY', toolDenialKind: 'CANARY new kind' }, [
      'Read',
      '2026-11-02T10:00:00.000Z',
    ]);
    expect(event?.type).toBe('tool_failed');
    expect(event?.data['tool']).toMatchObject({ failure_type: 'denied' });
    expect(event?.denial).toEqual({});
  });

  it('keeps is_interrupt on a denied call that was also cut short', () => {
    const [event] = run(
      { toolDenialKind: 'cancelled', toolDenialBeforeRun: false, interruptedBySendNow: true },
      ['Read', '2026-11-02T10:00:00.000Z'],
      { is_error: true },
    );
    expect(event?.data['tool']).toMatchObject({ failure_type: 'denied', is_interrupt: true });
    expect(event?.denial).toEqual({ kind: 'cancelled', before_run: false });
  });

  it('adds no denial to a failure without a denial kind', () => {
    const [event] = run({ toolUseResult: 'x' }, ['Read', '2026-11-02T10:00:00.000Z'], {
      is_error: true,
    });
    expect(event).not.toHaveProperty('denial');
  });

  it('keeps a recorded is_interrupt false on a failed Bash result', () => {
    const [event] = run(
      { toolUseResult: { interrupted: false } },
      ['Bash', '2026-11-02T10:00:00.000Z'],
      { is_error: true },
    );
    expect(event?.data['tool']).toEqual({ name: 'Bash', is_interrupt: false, duration_ms: 5000 });
  });

  it('treats a string result without is_error as a normal tool use', () => {
    const [event] = run({ toolUseResult: 'done' }, ['Read', '2026-11-02T10:00:00.000Z']);
    expect(event?.type).toBe('postToolUse');
  });
});

describe('onAssistant', () => {
  it(`keeps at most ${MAX_PENDING} pending calls, dropping the oldest`, () => {
    const pending: Pending = {};
    const calls = Array.from({ length: MAX_PENDING + 10 }, (_, i) => ({
      type: 'tool_use',
      id: `t${i}`,
      name: 'Read',
      input: {},
    }));
    onAssistant(calls, AT, pending);
    const ids = Object.keys(pending);
    expect(ids).toHaveLength(MAX_PENDING);
    expect(ids[0]).toBe('t10');
    expect(ids.at(-1)).toBe(`t${MAX_PENDING + 9}`);
  });

  it('never stores a tool input', () => {
    const pending: Pending = {};
    onAssistant(
      [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'CANARY' } }],
      AT,
      pending,
    );
    expect(JSON.stringify(pending)).not.toContain('CANARY');
  });
});
