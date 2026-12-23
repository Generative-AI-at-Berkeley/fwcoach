import {
  appendFileSync,
  chmodSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EventType, GenerationStatus, Harness } from '@fwcoach/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { normalize } from '../../normalize/normalizer.js';
import { ContentLevel, applyPolicy } from '../../policy/content-level.js';
import type { Cursor, Observation } from '../types.js';
import { KIRO_DIR_FORMAT, KiroAdapter } from './index.js';
import { AUXILIARY_CREDIT_SOURCE, CREDIT_UNIT, TURN_CREDIT_SOURCE } from './parser.js';

// Synthetic Kiro data, one folder per case: `kiro/` is a fake ~/.kiro.
// Every free-text field and path contains CANARY. No event may contain it.
const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'fixtures', 'kiro');
const SESSION = 'sess_00000000-0000-4000-8000-00000000a001';
const signal = new AbortController().signal;
const ctx = {
  harness: Harness.Kiro,
  harnessVersion: null,
  agentVersion: '0.1.0',
  deviceId: 'dev_SYNTHETIC0001',
  sentAt: '2026-11-20T11:00:00.000Z',
  os: 'darwin',
  osVersion: '25.0.0',
};

function root(name: string): string {
  return join(FIXTURES, name, 'kiro');
}

async function collect(dir: string, since?: Cursor) {
  return new KiroAdapter({ root: dir }).collect({ since, signal });
}

function ofType(observations: Observation[], type: string): Observation[] {
  return observations.filter((o) => o.type === type);
}

/** The per-turn credit events, without the auxiliary credits Kiro bills beside them. */
function turnCredits(observations: Observation[]): Observation[] {
  return ofType(observations, EventType.TokenUsage).filter(
    (o) => o.credits?.source === TURN_CREDIT_SOURCE,
  );
}

describe('KiroAdapter.detect', () => {
  it('finds the IDE session layout', async () => {
    await expect(new KiroAdapter({ root: root('normal') }).detect()).resolves.toEqual({
      installed: true,
      formats: [KIRO_DIR_FORMAT],
      warnings: [],
    });
  });

  it('reports no install when there is no sessions folder', async () => {
    await expect(new KiroAdapter({ root: join(FIXTURES, 'nope') }).detect()).resolves.toEqual({
      installed: false,
      formats: [],
      warnings: [],
    });
  });

  it('warns about the unverified CLI layout instead of failing', async () => {
    const result = await new KiroAdapter({ root: root('cli-layout') }).detect();
    expect(result.installed).toBe(true);
    expect(result.formats).toEqual([KIRO_DIR_FORMAT]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/CLI/);
  });
});

describe('KiroAdapter.collect', () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function copyCase(name: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'fwcoach-kiro-'));
    temps.push(dir);
    cpSync(root(name), dir, { recursive: true });
    return dir;
  }

  function messagesOf(dir: string): string {
    const bucket = readdirSync(join(dir, 'sessions')).find((d) => d !== 'cli') as string;
    return join(dir, 'sessions', bucket, SESSION, 'messages.jsonl');
  }

  it('emits sessionStart, one credits event per turn, and failed tools', async () => {
    const { observations } = await collect(root('normal'));
    expect(observations.map((o) => o.type)).toEqual([
      EventType.SessionStart,
      EventType.TokenUsage,
      EventType.TokenUsage,
      EventType.ToolFailed,
      EventType.TokenUsage,
      EventType.TokenUsage,
    ]);

    const [start] = ofType(observations, EventType.SessionStart);
    expect(start).toMatchObject({
      occurredAt: '2026-11-20T09:59:58.000Z',
      session: { sessionId: SESSION },
      repoName: 'example-repo',
      model: { name: 'auto' },
    });

    const turns = ofType(observations, EventType.TokenUsage).filter(
      (o) => o.credits?.source === TURN_CREDIT_SOURCE,
    );
    expect(turns.map((t) => t.credits)).toEqual([
      {
        amount: 0.0668,
        unit: CREDIT_UNIT,
        source: TURN_CREDIT_SOURCE,
        spent_at: '2026-11-20T10:00:08.000Z',
      },
      {
        amount: 0.4732,
        unit: CREDIT_UNIT,
        source: TURN_CREDIT_SOURCE,
        spent_at: '2026-11-20T10:10:08.000Z',
      },
    ]);
    expect(turns[0]?.session.promptId).toBe('10000000-0000-4000-8000-000000000001');
    expect(turns[0]?.data).toEqual({
      generation: {
        id: '10000000-0000-4000-8000-000000000001',
        loop_count: 4,
        status: 'completed',
      },
      tokens: {},
    });

    const [failed] = ofType(observations, EventType.ToolFailed);
    // Kiro does not record why a tool failed, so the type is left out, not guessed.
    expect(failed?.data).toEqual({ tool: { name: 'execute_bash' } });
  });

  it('sends the auxiliary credits Kiro bills outside the turns, once per turn as its newest value', async () => {
    const { observations } = await collect(root('normal'));
    const auxiliary = observations.filter((o) => o.credits?.source === AUXILIARY_CREDIT_SOURCE);
    // The rollup keeps the newest value per generation, so a constant ID
    // per session counts the amount once however many turns repeat it.
    expect(auxiliary.map((o) => [o.credits, o.data])).toEqual(
      ['2026-11-20T10:00:06.000Z', '2026-11-20T10:10:06.000Z'].map((at) => [
        { amount: 0.0058, unit: CREDIT_UNIT, source: AUXILIARY_CREDIT_SOURCE, spent_at: at },
        { generation: { id: 'auxiliary', status: GenerationStatus.Completed }, tokens: {} },
      ]),
    );
    for (const o of auxiliary) {
      expect(o.session.sessionId).toBe(SESSION);
      expect(normalize(o, ctx).ext.fwcoach?.credits?.source).toBe(AUXILIARY_CREDIT_SOURCE);
    }
  });

  it('sends no auxiliary credits when the split carries no number', async () => {
    const { observations } = await collect(root('subagent'));
    expect(observations.filter((o) => o.credits?.source === AUXILIARY_CREDIT_SOURCE)).toEqual([]);
  });

  it('never invents tokens: Kiro token classes are left out, not zero', async () => {
    const { observations } = await collect(root('normal'));
    for (const turn of ofType(observations, EventType.TokenUsage)) {
      expect(turn.data['tokens']).toEqual({});
    }
  });

  it('produces valid events that carry no content, paths or hostnames', async () => {
    const { observations } = await collect(root('normal'));
    const events = observations.map((o) => normalize(o, ctx));
    expect(JSON.stringify(events)).not.toContain('CANARY');
    for (const event of events) expect(event.source.ide).toBe('kiro');
  });

  it('would notice a leak: the fixtures do contain the marker', () => {
    expect(readFileSync(messagesOf(root('normal')), 'utf8')).toContain('CANARY');
    const lease = readdirSync(join(root('normal'), 'session-leases'))[0] as string;
    expect(readFileSync(join(root('normal'), 'session-leases', lease), 'utf8')).toContain(
      'CANARY-host',
    );
  });

  it('gives identical events when the same data is parsed again', async () => {
    const first = (await collect(root('normal'))).observations.map((o) => normalize(o, ctx));
    const second = (await collect(root('normal'))).observations.map((o) => normalize(o, ctx));
    expect(second).toEqual(first);
    const ids = first.map((e) => e.event_id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('reads nothing new on a second pass with the saved cursor', async () => {
    const first = await collect(root('normal'));
    const second = await collect(root('normal'), first.cursor);
    expect(second.observations).toEqual([]);
    expect(second.cursor).toEqual(first.cursor);
  });

  it('leaves a turn Kiro is still writing for a later pass, then reads it whole', async () => {
    const dir = copyCase('in-progress');
    const first = await collect(dir);
    expect(turnCredits(first.observations)).toHaveLength(1);
    expect(ofType(first.observations, EventType.ToolFailed)).toHaveLength(0);

    // The rest of turn 2, as Kiro would append it.
    const whole = readFileSync(messagesOf(root('normal')), 'utf8').split('\n');
    const written = readFileSync(messagesOf(dir), 'utf8').split('\n').length - 1;
    appendFileSync(messagesOf(dir), whole.slice(written).join('\n'));

    const second = await collect(dir, first.cursor);
    expect(second.observations.map((o) => o.type)).toEqual([
      EventType.ToolFailed,
      EventType.TokenUsage,
      EventType.TokenUsage,
    ]);
    expect(turnCredits(second.observations)[0]?.credits?.amount).toBe(0.4732);
  });

  it('matches a single read when the same data arrives in two passes', async () => {
    const once = (await collect(root('normal'))).observations;
    const dir = copyCase('in-progress');
    const first = await collect(dir);
    const whole = readFileSync(messagesOf(root('normal')), 'utf8').split('\n');
    const written = readFileSync(messagesOf(dir), 'utf8').split('\n').length - 1;
    appendFileSync(messagesOf(dir), whole.slice(written).join('\n'));
    const second = await collect(dir, first.cursor);
    expect([...first.observations, ...second.observations]).toEqual(once);
  });

  it('stops before a half-written last line', async () => {
    const { observations } = await collect(root('truncated'));
    expect(observations.map((o) => o.type)).toEqual([
      EventType.SessionStart,
      EventType.TokenUsage,
      EventType.TokenUsage,
    ]);
  });

  it('counts unknown records and unparsable lines as drift and keeps going', async () => {
    const adapter = new KiroAdapter({ root: root('drift') });
    const { observations } = await adapter.collect({ since: undefined, signal });
    expect(turnCredits(observations)).toHaveLength(1);
    expect(adapter.drift()).toMatchObject({
      unknownRecordTypes: 1,
      unparsableLines: 1,
      names: { 'record:brand_new_kind': 1 },
    });
  });

  it('starts a session again when messages.jsonl is shorter than the saved offset', async () => {
    const dir = copyCase('normal');
    const first = await collect(dir);
    rmSync(messagesOf(dir));
    appendFileSync(messagesOf(dir), '');
    const second = await collect(dir, first.cursor);
    expect(second.observations).toEqual([]);
    expect(JSON.parse(Object.values(second.cursor)[0] as string)).toEqual({ o: 0, s: 1 });
  });

  /** Rewrites messages.jsonl line by line. */
  function editLines(dir: string, edit: (line: Record<string, unknown>) => void): void {
    const file = messagesOf(dir);
    const lines = readFileSync(file, 'utf8').split('\n');
    const out = lines.map((raw) => {
      if (raw === '') return raw;
      const line = JSON.parse(raw) as Record<string, unknown>;
      edit(line);
      return JSON.stringify(line);
    });
    writeFileSync(file, out.join('\n'));
  }

  it('counts a bad line in an open turn once, when the turn completes', async () => {
    const dir = copyCase('in-progress');
    const written = readFileSync(messagesOf(dir), 'utf8').split('\n').length - 1;
    appendFileSync(messagesOf(dir), 'not json\n');
    const adapter = new KiroAdapter({ root: dir });
    const first = await adapter.collect({ since: undefined, signal });
    const second = await adapter.collect({ since: first.cursor, signal });
    expect(adapter.drift().unparsableLines).toBe(0);

    const whole = readFileSync(messagesOf(root('normal')), 'utf8').split('\n');
    appendFileSync(messagesOf(dir), whole.slice(written).join('\n'));
    const third = await adapter.collect({ since: second.cursor, signal });
    expect(turnCredits(third.observations)).toHaveLength(1);
    await adapter.collect({ since: third.cursor, signal });
    expect(adapter.drift().unparsableLines).toBe(1);
  });

  it('maps an unknown turn status to unknown and never sends the raw value', async () => {
    const dir = copyCase('normal');
    editLines(dir, (line) => {
      const payload = line['payload'] as Record<string, unknown>;
      if (payload['type'] === 'usage_summary') payload['status'] = 'aborted by user CANARY';
    });
    const adapter = new KiroAdapter({ root: dir });
    const { observations } = await adapter.collect({ since: undefined, signal });
    const turns = turnCredits(observations);
    expect(turns).toHaveLength(2);
    for (const turn of turns) {
      expect(turn.data['generation']).toMatchObject({ status: GenerationStatus.Unknown });
    }
    expect(JSON.stringify(observations.map((o) => normalize(o, ctx)))).not.toContain('CANARY');
    expect(adapter.drift().names).toMatchObject({ 'value:usage_summary.status': 2 });
  });

  it('leaves loop_count out when a turn lists no requests, instead of sending 0', async () => {
    const dir = copyCase('normal');
    editLines(dir, (line) => {
      const payload = line['payload'] as Record<string, unknown>;
      if (payload['type'] === 'usage_summary') delete payload['requestIds'];
    });
    const adapter = new KiroAdapter({ root: dir });
    const { observations } = await adapter.collect({ since: undefined, signal });
    const [turn] = turnCredits(observations);
    expect(turn?.data['generation']).not.toHaveProperty('loop_count');
    expect(() => normalize(turn!, ctx)).not.toThrow();
    expect(adapter.drift().names).toMatchObject({ 'value:usage_summary.requestIds': 2 });
  });

  it('reads a rewritten messages.jsonl again even when it is the same size', async () => {
    const dir = copyCase('normal');
    const first = await collect(dir);
    const before = readFileSync(messagesOf(dir), 'utf8');
    // Same bytes except the first line's id, as a compaction rewrite might leave it.
    writeFileSync(messagesOf(dir), before.replace('context_snapshot_2', 'context_snapshot_3'));
    expect(readFileSync(messagesOf(dir), 'utf8')).toHaveLength(before.length);

    const second = await collect(dir, first.cursor);
    expect(second.observations.map((o) => o.type)).toEqual([
      EventType.TokenUsage,
      EventType.TokenUsage,
      EventType.ToolFailed,
      EventType.TokenUsage,
      EventType.TokenUsage,
    ]);
  });
});

describe('KiroAdapter sub-executions', () => {
  const SUB_A = '40000000-0000-4000-8000-00000000000a';
  const SUB_B = '40000000-0000-4000-8000-00000000000b';
  const temps: string[] = [];
  afterEach(() => {
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function copySubagent(): string {
    const dir = mkdtempSync(join(tmpdir(), 'fwcoach-kiro-sub-'));
    temps.push(dir);
    cpSync(root('subagent'), dir, { recursive: true });
    return dir;
  }

  function sessionDir(dir: string): string {
    return join(dir, 'sessions', '0123456789abcdef', SESSION);
  }

  it('emits one agent_invoked per finished subagent, under the parent session', async () => {
    const { observations } = await collect(root('subagent'));
    const agents = ofType(observations, EventType.AgentInvoked);
    expect(agents.map((a) => a.data)).toEqual([
      {
        artifact: { name: 'fast-task-workflow', type: 'agents', resolved: true },
        invocation: { source: 'tool' },
        tool: { name: 'invoke_sub_agent' },
        subagent: { duration_ms: 10_500, model: null, status: 'completed' },
      },
      {
        artifact: { name: 'spec-task-execution', type: 'agents', resolved: true },
        invocation: { source: 'tool' },
        tool: { name: 'invoke_sub_agent' },
        subagent: { duration_ms: 60_000, model: null, status: 'completed' },
      },
    ]);
    for (const agent of agents) {
      expect(agent.session.sessionId).toBe(SESSION);
      // The run is the parent's action, so the event itself is not marked as subagent work.
      expect(agent.subagent).toBeUndefined();
    }
  });

  it('marks events from inside a sub-execution with the parent link', async () => {
    const { observations } = await collect(root('subagent'));
    const failed = ofType(observations, EventType.ToolFailed);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      session: { sessionId: SESSION },
      subagent: { parentSessionId: SESSION, subagentId: SUB_B },
      data: { tool: { name: 'execute_bash' } },
    });
    const event = normalize(failed[0]!, ctx);
    expect(event.ext.fwcoach).toMatchObject({ is_subagent: true, subagent_id: SUB_B });
  });

  it('counts credits once: on the parent turn, never from a sub-execution', async () => {
    const { observations } = await collect(root('subagent'));
    const credited = observations.filter((o) => o.credits !== undefined);
    expect(credited).toHaveLength(1);
    expect(credited[0]?.credits?.amount).toBe(2.04);
    expect(credited[0]?.subagent).toBeUndefined();
  });

  it('leaves a running subagent for later, then reads its file once it finishes', async () => {
    const dir = copySubagent();
    const first = await collect(dir);
    // The third run's file has a failed tool, but its turn is still open.
    expect(ofType(first.observations, EventType.ToolFailed)).toHaveLength(1);

    const messages = join(sessionDir(dir), 'messages.jsonl');
    const exec = '10000000-0000-4000-8000-000000000002';
    const sub = '40000000-0000-4000-8000-00000000000c';
    const more = [
      {
        id: 'later-complete',
        timestamp: '2026-11-20T10:10:30.000Z',
        payload: {
          type: 'sub_agent_complete',
          parentExecutionId: exec,
          subSessionId: sub,
          response: 'CANARY response',
          status: 'success',
        },
      },
      {
        id: `${exec}-turn-end`,
        timestamp: '2026-11-20T10:10:31.000Z',
        payload: { type: 'turn_end', executionId: exec, turnId: exec },
      },
    ];
    appendFileSync(messages, more.map((l) => JSON.stringify(l)).join('\n') + '\n');

    const second = await collect(dir, first.cursor);
    expect(second.observations.map((o) => o.type)).toEqual([
      EventType.AgentInvoked,
      EventType.ToolFailed,
    ]);
    expect(second.observations[1]?.subagent).toEqual({ parentSessionId: SESSION, subagentId: sub });

    const third = await collect(dir, second.cursor);
    expect(third.observations).toEqual([]);
  });

  it('gives identical, unique, content-free events on a second read', async () => {
    const first = (await collect(root('subagent'))).observations.map((o) => normalize(o, ctx));
    const second = (await collect(root('subagent'))).observations.map((o) => normalize(o, ctx));
    expect(second).toEqual(first);
    expect(new Set(first.map((e) => e.event_id)).size).toBe(first.length);
    expect(JSON.stringify(first)).not.toContain('CANARY');
  });

  it('keeps the subagent tool name at L1, since it is a Kiro built-in', async () => {
    const { observations } = await collect(root('subagent'));
    const [agent] = ofType(observations, EventType.AgentInvoked);
    const result = applyPolicy(normalize(agent!, ctx), ContentLevel.L1);
    expect(result.action).not.toBe('drop');
    expect(JSON.stringify(result)).toContain('"invoke_sub_agent"');
  });

  it('counts a finished subagent with no file as drift and keeps going', async () => {
    const dir = copySubagent();
    rmSync(join(sessionDir(dir), 'sub-executions', `${SUB_A}.jsonl`));
    const adapter = new KiroAdapter({ root: dir });
    const { observations } = await adapter.collect({ since: undefined, signal });
    expect(ofType(observations, EventType.AgentInvoked)).toHaveLength(2);
    expect(adapter.drift().names).toMatchObject({ 'value:sub_agent_complete.file': 1 });
  });

  // Root ignores file modes, so the permission error cannot be produced there.
  it.skipIf(process.getuid?.() === 0)(
    'keeps the turn for the next pass when a sub-execution file cannot be read',
    async () => {
      const dir = copySubagent();
      const subDir = join(sessionDir(dir), 'sub-executions');
      chmodSync(subDir, 0o000);
      const adapter = new KiroAdapter({ root: dir });
      const first = await adapter.collect({ since: undefined, signal });
      chmodSync(subDir, 0o755);
      expect(ofType(first.observations, EventType.AgentInvoked)).toHaveLength(0);
      expect(adapter.drift().names).not.toHaveProperty('value:sub_agent_complete.file');

      const second = await adapter.collect({ since: first.cursor, signal });
      expect(ofType(second.observations, EventType.AgentInvoked)).toHaveLength(2);
    },
  );

  it('sends an unknown subagent status as unknown and never the raw value', async () => {
    const dir = copySubagent();
    const messages = join(sessionDir(dir), 'messages.jsonl');
    writeFileSync(
      messages,
      readFileSync(messages, 'utf8').replace('"status":"success"}', '"status":"CANARY-status"}'),
    );
    const adapter = new KiroAdapter({ root: dir });
    const { observations } = await adapter.collect({ since: undefined, signal });
    const [agent] = ofType(observations, EventType.AgentInvoked);
    expect(agent?.data['subagent']).toMatchObject({ status: 'unknown' });
    expect(JSON.stringify(observations)).not.toContain('CANARY');
    expect(adapter.drift().names).toMatchObject({ 'value:sub_agent_complete.status': 1 });
  });
});
