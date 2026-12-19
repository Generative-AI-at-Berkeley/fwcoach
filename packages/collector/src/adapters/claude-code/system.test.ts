import { EventType } from '@fwcoach/contracts';
import { describe, expect, it } from 'vitest';

import type { Base } from './record.js';
import { onApiErrorReply, onSystem } from './system.js';

const base: Base = (type, msg, ...key) => ({
  type,
  msg,
  occurredAt: '2026-11-03T09:00:10.000Z',
  sourceKey: ['s', ...key],
  session: { sessionId: 's' },
});

const system = (subtype: string, fields: Record<string, unknown>) =>
  onSystem({ type: 'system', subtype, content: 'CANARY text', ...fields }, base);

describe('onSystem', () => {
  it('maps an api_error retry to its status and retry counts, never the message', () => {
    const event = system('api_error', {
      error: { status: 529, message: 'CANARY', formatted: 'CANARY' },
      retryAttempt: 2,
      maxRetries: 10,
      retryInMs: 1200,
      source: 'connection_retry',
    });
    expect(event?.type).toBe(EventType.ApiError);
    expect(event?.data).toEqual({
      error: { status: 529 },
      retry: { attempt: 2, max_attempts: 10, delay_ms: 1200, source: 'connection_retry' },
    });
    expect(JSON.stringify(event)).not.toContain('CANARY');
  });

  it('leaves out an api_error status and retry source it does not have or know', () => {
    const event = system('api_error', { error: { message: 'CANARY' }, source: 'CANARY source' });
    expect(event?.data).toEqual({ error: {}, retry: {} });
  });

  it('maps compact_boundary to the trigger, token counts and duration', () => {
    const event = system('compact_boundary', {
      compactMetadata: {
        trigger: 'manual',
        preTokens: 150000,
        postTokens: 20000,
        durationMs: 9000,
      },
      logicalParentUuid: 'CANARY',
    });
    expect(event?.type).toBe(EventType.ContextCompacted);
    expect(event?.data).toEqual({
      compaction: { trigger: 'manual', pre_tokens: 150000, post_tokens: 20000, duration_ms: 9000 },
    });
  });

  it('leaves out compaction facts that are missing, never 0', () => {
    const event = system('compact_boundary', { compactMetadata: { trigger: 'CANARY' } });
    expect(event?.data).toEqual({ compaction: {} });
  });

  it('maps stop_hook_summary to counts and durations, never commands or error text', () => {
    const event = system('stop_hook_summary', {
      hookCount: 3,
      hookInfos: [
        { command: 'CANARY /home/dev/hook.sh', durationMs: 12 },
        { command: 'CANARY' },
        { command: 'CANARY', durationMs: 40 },
      ],
      hookErrors: ['CANARY error'],
      preventedContinuation: true,
      stopReason: 'CANARY',
    });
    expect(event?.type).toBe(EventType.StopHooksRan);
    expect(event?.data).toEqual({
      hooks: { count: 3, durations_ms: [12, 40], error_count: 1, prevented_continuation: true },
    });
    expect(JSON.stringify(event)).not.toContain('CANARY');
  });

  it('maps model_refusal_fallback to the category and both model IDs only', () => {
    const event = system('model_refusal_fallback', {
      apiRefusalCategory: 'cyber',
      apiRefusalExplanation: 'CANARY explanation',
      originalModel: 'claude-example-1',
      fallbackModel: 'claude-example-2',
      refusedUserMessageUuid: 'CANARY',
    });
    expect(event?.type).toBe(EventType.ModelFallback);
    expect(event?.data).toEqual({
      fallback: {
        refusal_category: 'cyber',
        original_model: 'claude-example-1',
        fallback_model: 'claude-example-2',
      },
    });
  });

  it('leaves out a model ID that is not a plain identifier', () => {
    const event = system('model_refusal_fallback', { originalModel: 'CANARY model text' });
    expect(event?.data).toEqual({ fallback: {} });
  });

  it('maps turn_duration to the pending background agent count, keeping a measured 0', () => {
    const event = system('turn_duration', { durationMs: 11000, pendingBackgroundAgentCount: 0 });
    expect(event?.type).toBe(EventType.TurnCompleted);
    expect(event?.data).toEqual({ turn: { pending_background_agents: 0 } });
  });

  it('makes no turn_completed when the record has no pending count', () => {
    expect(system('turn_duration', { durationMs: 11000 })).toBeNull();
  });

  it('maps scheduled_task_fire to kinds and the no-op streak, never the cron or prompt', () => {
    const event = system('scheduled_task_fire', {
      cron: '*/5 * * * *',
      cronKind: 'loop',
      taskId: 'task-CANARY',
      taskKind: 'loop',
      prompt: 'CANARY prompt',
      noOpStreak: 4,
    });
    expect(event?.type).toBe(EventType.ScheduledTaskFired);
    expect(event?.data).toEqual({
      scheduled_task: { cron_kind: 'loop', task_kind: 'loop', no_op_streak: 4 },
    });
    expect(JSON.stringify(event)).not.toContain('CANARY');
    expect(JSON.stringify(event)).not.toContain('*/5');
  });

  it.each(['informational', 'local_command', 'away_summary', 'CANARY'])(
    'makes no event for subtype %s',
    (subtype) => {
      expect(system(subtype, { usageReport: { cost: 1 } })).toBeNull();
    },
  );
});

describe('onApiErrorReply', () => {
  it('maps a synthetic API error reply to status, type, class and quota', () => {
    const event = onApiErrorReply(
      {
        type: 'assistant',
        isApiErrorMessage: true,
        apiError: 'CANARY_code',
        apiErrorParams: { line: 'CANARY' },
        apiErrorStatus: 429,
        apiErrorType: 'rate_limit_error',
        error: 'rate_limit',
        quotaLimits: {
          status: 'rejected',
          rateLimitType: 'five_hour',
          resetsAt: 1800000000,
          overageDisabledReason: 'CANARY',
        },
      },
      base,
    );
    expect(event?.type).toBe(EventType.ApiError);
    expect(event?.data).toEqual({
      error: { status: 429, type: 'rate_limit_error', category: 'rate_limit' },
      quota: {
        status: 'rejected',
        rate_limit_type: 'five_hour',
        resets_at: '2027-01-15T08:00:00.000Z',
      },
    });
    expect(JSON.stringify(event)).not.toContain('CANARY');
  });

  it('maps a stream cut without a status', () => {
    const event = onApiErrorReply(
      { isApiErrorMessage: true, error: 'server_error', streamCutCause: 'stream_suspended' },
      base,
    );
    expect(event?.data).toEqual({
      error: { category: 'server_error', stream_cut_cause: 'stream_suspended' },
    });
  });

  it('makes no event for a reply that is not an API error', () => {
    expect(onApiErrorReply({ isApiErrorMessage: false, error: 'rate_limit' }, base)).toBeNull();
    expect(onApiErrorReply({}, base)).toBeNull();
  });

  it('leaves out a status outside the HTTP range', () => {
    const event = onApiErrorReply({ isApiErrorMessage: true, apiErrorStatus: 0 }, base);
    expect(event?.data).toEqual({ error: {} });
  });
});
