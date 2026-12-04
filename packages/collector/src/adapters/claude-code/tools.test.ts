import { describe, expect, it } from 'vitest';

import type { Observation } from '../types.js';
import type { Base, Pending } from './record.js';
import { onAssistant, onUser } from './tools.js';

const base: Base = (type, msg, ...key) => ({
  type,
  msg,
  occurredAt: '2026-11-02T10:00:05.000Z',
  sourceKey: ['s', ...key],
  session: { sessionId: 's' },
});
const noAgent = () => undefined;

function run(result: Record<string, unknown>, call = ['Agent', '2026-11-02T10:00:00.000Z']) {
  const pending: Pending = {};
  onAssistant(
    [{ type: 'tool_use', id: 't1', name: call[0], input: {} }],
    call[1] as string,
    pending,
  );
  const block = { type: 'tool_result', tool_use_id: 't1', content: 'x' };
  return onUser(result, [block], '2026-11-02T10:00:05.000Z', pending, noAgent, base);
}

describe('onUser', () => {
  it('ignores a prompt that mentions a command tag without starting with one', () => {
    const text = 'see <command-name>/x</command-name>';
    expect(onUser({}, text, '2026-11-02T10:00:05.000Z', {}, noAgent, base)).toEqual([]);
  });

  it('skips a result whose call it never saw', () => {
    const block = { type: 'tool_result', tool_use_id: 'gone', content: 'x' };
    expect(onUser({}, [block], '2026-11-02T10:00:05.000Z', {}, noAgent, base)).toEqual([]);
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

  it('never reads a failed tool string result', () => {
    const [event] = run({ toolUseResult: 'Error: /secret/path' }, [
      'Read',
      '2026-11-02T10:00:00.000Z',
    ]);
    expect(JSON.stringify(event)).not.toContain('secret');
    expect(event?.type).toBe('postToolUse');
  });
});
