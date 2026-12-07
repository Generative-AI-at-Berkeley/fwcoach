import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { TelemetryEvent } from './event.js';

const dir = join(import.meta.dirname, '..', 'fixtures', 'v2');
const files = readdirSync(dir).filter((f) => f.endsWith('.json'));

describe('v2 fixtures', () => {
  it('has at least one fixture', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it.each(files)('%s parses against the schema', (file) => {
    const raw: unknown = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    const result = TelemetryEvent.safeParse(raw);
    expect(result.error?.issues ?? []).toEqual([]);
  });

  it.each(files)('%s is named after its event_type', (file) => {
    const event = TelemetryEvent.parse(JSON.parse(readFileSync(join(dir, file), 'utf8')));
    expect(file).toBe(`${event.event_type}.json`);
  });
});

describe('TelemetryEvent', () => {
  const sample = JSON.parse(readFileSync(join(dir, 'sessionStart.json'), 'utf8')) as Record<
    string,
    unknown
  >;

  it('rejects a full path in repo.name', () => {
    const bad = { ...sample, repo: { name: '/Users/someone/code/app' } };
    expect(TelemetryEvent.safeParse(bad).success).toBe(false);
  });

  it('rejects an unknown event_type', () => {
    expect(TelemetryEvent.safeParse({ ...sample, event_type: 'nope' }).success).toBe(false);
  });

  function fixture(type: string): Record<string, unknown> {
    return JSON.parse(readFileSync(join(dir, `${type}.json`), 'utf8')) as Record<string, unknown>;
  }

  it('rejects a tracked artifact without a name', () => {
    const event = fixture('postToolUse');
    const data = event['data'] as { artifacts: Record<string, unknown>[] };
    delete data.artifacts[0]?.['name'];
    expect(TelemetryEvent.safeParse(event).success).toBe(false);
  });

  // A Claude Code user skill is a bare folder: no plugin manifest, so no bu or version.
  it.each(['artifact_first_seen', 'postToolUse'])(
    'accepts a %s artifact without bu or version',
    (type) => {
      const event = fixture(type);
      const data = event['data'] as { artifact?: Record<string, unknown>; artifacts?: unknown[] };
      const userSkill = { name: 'example-user-skill', type: 'skill', scope: 'user' };
      if (type === 'postToolUse') data.artifacts = [userSkill];
      else data.artifact = userSkill;
      const result = TelemetryEvent.safeParse(event);
      expect(result.error?.issues ?? []).toEqual([]);
    },
  );

  // Claude Code records that a tool failed but not why, so these are left out.
  it('accepts a tool failure without failure_type or is_interrupt', () => {
    const event = fixture('tool_failed');
    const tool = (event['data'] as { tool: Record<string, unknown> }).tool;
    delete tool['failure_type'];
    delete tool['is_interrupt'];
    const result = TelemetryEvent.safeParse(event);
    expect(result.error?.issues ?? []).toEqual([]);
  });

  // Not registered yet, or the dev token, which never expires. Neither has a date.
  it.each(['none', 'present'])(
    'accepts a heartbeat with no upload yet and credential %s without expiry',
    (state) => {
      const event = fixture('daemon_heartbeat');
      const data = event['data'] as Record<string, Record<string, unknown>>;
      data['upload'] = { last_success_at: null, state: 'backing_off' };
      data['credential'] = { state, expires_at: null };
      const result = TelemetryEvent.safeParse(event);
      expect(result.error?.issues ?? []).toEqual([]);
    },
  );

  it('rejects a heartbeat with an expiry but no credential', () => {
    const event = fixture('daemon_heartbeat');
    const data = event['data'] as Record<string, Record<string, unknown>>;
    data['credential'] = { state: 'none', expires_at: '2026-11-03T09:00:00.000Z' };
    expect(TelemetryEvent.safeParse(event).success).toBe(false);
  });

  // A newer collector may add a field before the backend knows it. Rejected
  // records are never resent, so failing here would lose every heartbeat.
  it('accepts a heartbeat with a field this schema does not know', () => {
    const event = fixture('daemon_heartbeat');
    const data = event['data'] as Record<string, Record<string, unknown>>;
    data['future_field'] = { value: 1 };
    const result = TelemetryEvent.safeParse(event);
    expect(result.error?.issues ?? []).toEqual([]);
  });

  it('strips the rejected event itself from event_rejected', () => {
    const event = fixture('event_rejected');
    const data = event['data'] as { rejected: Record<string, unknown> };
    data.rejected['payload'] = fixture('postToolUse');
    const parsed = TelemetryEvent.parse(event);
    expect(parsed.data).toEqual({
      rejected: {
        event_id: 'c71e5b09-4d2a-4f86-8e3c-9b0a1d2e3f47',
        event_type: 'postToolUse',
        bytes: 6291456,
        reason: 'too_large',
      },
    });
  });

  it('rejects a negative tool duration', () => {
    const event = fixture('tool_failed');
    (event['data'] as { tool: Record<string, unknown> }).tool['duration_ms'] = -1;
    expect(TelemetryEvent.safeParse(event).success).toBe(false);
  });
});
