import { release } from 'node:os';

import { eventId, EventType, Harness, SCHEMA_NAME, SCHEMA_VERSION } from '@fwcoach/contracts';
import { describe, expect, it } from 'vitest';

import type { Observation } from '../adapters/types.js';
import { normalize, NormalizeError } from './normalizer.js';

const ctx = { harnessVersion: '1.0.0', agentVersion: '0.1.0', deviceId: 'dev_TEST' };
const cc = { ...ctx, harness: Harness.ClaudeCode };

const obs: Observation = {
  type: EventType.SessionStart,
  occurredAt: '2026-10-07T11:40:19.000Z',
  sourceKey: ['session-1', 0],
  msg: 'session started',
  session: { sessionId: 'session-1' },
  data: {},
};

describe('normalize: envelope', () => {
  it('fills the schema, version, type and message', () => {
    expect(normalize(obs, cc)).toMatchObject({
      schema: SCHEMA_NAME,
      schema_version: SCHEMA_VERSION,
      event_type: 'sessionStart',
      msg: 'session started',
      occurred_at: obs.occurredAt,
    });
  });

  it('derives the event ID from the harness, type and source key only', () => {
    const a = normalize(obs, cc);
    const b = normalize(obs, { ...cc, sentAt: '2026-10-08T00:00:00Z', deviceId: 'dev_OTHER' });
    expect(a.event_id).toBe(b.event_id);
    expect(a.event_id).toBe(eventId(Harness.ClaudeCode, EventType.SessionStart, 'session-1', 0));
    expect(normalize({ ...obs, sourceKey: ['session-1', 1] }, cc).event_id).not.toBe(a.event_id);
    expect(normalize(obs, { ...cc, harness: Harness.Kiro }).event_id).not.toBe(a.event_id);
  });

  it('uses occurred_at as sent_at until the uploader sets it', () => {
    expect(normalize(obs, cc).sent_at).toBe(obs.occurredAt);
    expect(normalize(obs, { ...cc, sentAt: '2026-10-08T00:00:00Z' }).sent_at).toBe(
      '2026-10-08T00:00:00Z',
    );
  });
});

describe('normalize: source', () => {
  it('reports the harness, its version and the agent version', () => {
    expect(normalize(obs, cc).source).toEqual({
      ide: 'claude-code',
      ide_version: '1.0.0',
      surface: null,
      hook_version: null,
      agent_version: '0.1.0',
    });
  });

  it('prefers the version the record itself carries', () => {
    expect(normalize({ ...obs, harnessVersion: '2.1.336' }, cc).source.ide_version).toBe('2.1.336');
  });

  it('keeps the real harness in ext when the pipeline does not accept it yet', () => {
    const event = normalize(obs, { ...ctx, harness: Harness.CursorAgent });
    expect(event.source.ide).toBe('cursor');
    expect(event.ext.fwcoach?.harness).toBe('cursor-agent');
    expect(normalize(obs, cc).ext).toEqual({});
  });
});

describe('normalize: device', () => {
  it('uses this machine unless the context pins it', () => {
    expect(normalize(obs, cc).device).toEqual({
      device_id: 'dev_TEST',
      machine_id: null,
      os: process.platform,
      os_version: release(),
    });
    expect(normalize(obs, { ...cc, os: 'darwin', osVersion: '25.0.0' }).device).toMatchObject({
      os: 'darwin',
      os_version: '25.0.0',
    });
  });
});

describe('normalize: session, model, repo, pdlc', () => {
  it('fills what the observation leaves out with null, never a made-up value', () => {
    const event = normalize(obs, cc);
    expect(event.session).toEqual({
      session_id: 'session-1',
      conversation_id: null,
      prompt_id: null,
      source: null,
    });
    expect(event.model).toEqual({ name: null, id: null, resolved: null, session: null });
    expect(event.repo).toEqual({ name: null });
    expect(event.pdlc).toEqual({ active: false });
  });

  it('passes through what the observation knows', () => {
    const event = normalize(
      {
        ...obs,
        session: { sessionId: 's', conversationId: 'c', promptId: 'p', source: 'startup' },
        model: { name: 'm', id: 'm-1' },
        repoName: 'example-repo',
      },
      cc,
    );
    expect(event.session).toEqual({
      session_id: 's',
      conversation_id: 'c',
      prompt_id: 'p',
      source: 'startup',
    });
    expect(event.model).toMatchObject({ name: 'm', id: 'm-1' });
    expect(event.repo.name).toBe('example-repo');
  });

  it('rejects a repo path instead of sending it', () => {
    expect(() => normalize({ ...obs, repoName: '/Users/someone/app' }, cc)).toThrow(NormalizeError);
  });
});

describe('normalize: ext', () => {
  it('marks subagent events with their parent', () => {
    const event = normalize(
      { ...obs, subagent: { parentSessionId: 'p-1', subagentId: 's-1' } },
      cc,
    );
    expect(event.ext.fwcoach).toEqual({
      is_subagent: true,
      parent_session_id: 'p-1',
      subagent_id: 's-1',
    });
  });

  it('flags an orphan and gives it no parent', () => {
    const event = normalize({ ...obs, subagent: { subagentId: 's-1', orphan: true } }, cc);
    expect(event.ext.fwcoach).toEqual({ is_subagent: true, subagent_id: 's-1', orphan: true });
  });

  it('carries credits as reported', () => {
    const credits = { amount: 1.25, unit: 'credits', source: 'kiro:x', spent_at: obs.occurredAt };
    const event = normalize({ ...obs, credits }, { ...ctx, harness: Harness.Kiro });
    expect(event.source.ide).toBe('kiro');
    expect(event.ext.fwcoach).toEqual({ credits });
  });
});

describe('normalize: errors', () => {
  it('names the event type and paths, never the offending value', () => {
    const bad = { ...obs, type: EventType.PostToolUse, data: { tool: { name: 'CANARY' } } };
    const error = (() => {
      try {
        normalize(bad, cc);
      } catch (e) {
        return e;
      }
      return null;
    })();
    expect(error).toBeInstanceOf(NormalizeError);
    expect((error as NormalizeError).message).toContain('postToolUse');
    expect((error as NormalizeError).paths).toContain('$.data.artifacts (invalid_type)');
    expect((error as NormalizeError).message).not.toContain('CANARY');
  });
});
