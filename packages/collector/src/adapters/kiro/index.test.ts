import { appendFileSync, cpSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EventType, Harness } from '@fwcoach/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { normalize } from '../../normalize/normalizer.js';
import type { Cursor, Observation } from '../types.js';
import { KIRO_DIR_FORMAT, KiroAdapter } from './index.js';
import { CREDIT_UNIT, TURN_CREDIT_SOURCE } from './parser.js';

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
      EventType.ToolFailed,
      EventType.TokenUsage,
    ]);

    const [start] = ofType(observations, EventType.SessionStart);
    expect(start).toMatchObject({
      occurredAt: '2026-11-20T09:59:58.000Z',
      session: { sessionId: SESSION },
      repoName: 'example-repo',
      model: { name: 'auto' },
    });

    const turns = ofType(observations, EventType.TokenUsage);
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
    expect(failed?.data).toEqual({
      tool: { name: 'execute_bash', failure_type: 'error', is_interrupt: false },
    });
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
    expect(ofType(first.observations, EventType.TokenUsage)).toHaveLength(1);
    expect(ofType(first.observations, EventType.ToolFailed)).toHaveLength(0);

    // The rest of turn 2, as Kiro would append it.
    const whole = readFileSync(messagesOf(root('normal')), 'utf8').split('\n');
    const written = readFileSync(messagesOf(dir), 'utf8').split('\n').length - 1;
    appendFileSync(messagesOf(dir), `${whole.slice(written).join('\n')}`);

    const second = await collect(dir, first.cursor);
    expect(second.observations.map((o) => o.type)).toEqual([
      EventType.ToolFailed,
      EventType.TokenUsage,
    ]);
    expect(ofType(second.observations, EventType.TokenUsage)[0]?.credits?.amount).toBe(0.4732);
  });

  it('matches a single read when the same data arrives in two passes', async () => {
    const once = (await collect(root('normal'))).observations;
    const dir = copyCase('in-progress');
    const first = await collect(dir);
    const whole = readFileSync(messagesOf(root('normal')), 'utf8').split('\n');
    const written = readFileSync(messagesOf(dir), 'utf8').split('\n').length - 1;
    appendFileSync(messagesOf(dir), `${whole.slice(written).join('\n')}`);
    const second = await collect(dir, first.cursor);
    expect([...first.observations, ...second.observations]).toEqual(once);
  });

  it('stops before a half-written last line', async () => {
    const { observations } = await collect(root('truncated'));
    expect(observations.map((o) => o.type)).toEqual([EventType.SessionStart, EventType.TokenUsage]);
  });

  it('counts unknown records and unparsable lines as drift and keeps going', async () => {
    const adapter = new KiroAdapter({ root: root('drift') });
    const { observations } = await adapter.collect({ since: undefined, signal });
    expect(ofType(observations, EventType.TokenUsage)).toHaveLength(1);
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
});
