import {
  ApiRetrySource,
  CompactionTrigger,
  EventType,
  MAX_HOOK_DURATIONS,
} from '@fwcoach/contracts';

import type { Observation } from '../types.js';
import { type Base, code, count, isObject, type Json, millis } from './record.js';
import { SystemSubtype } from './values.js';

const retrySources = new Set<string>(Object.values(ApiRetrySource));
const triggers = new Set<string>(Object.values(CompactionTrigger));

/** Keeps the entries whose value is defined, so a fact the record lacks is left out. */
function defined<T extends Record<string, unknown>>(fields: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(fields).filter(([, v]) => v !== undefined),
  ) as Partial<T>;
}

/** `value` if it is one of `known`, else nothing. */
function oneOf(value: unknown, known: ReadonlySet<string>): string | undefined {
  return typeof value === 'string' && known.has(value) ? value : undefined;
}

/** Epoch seconds, as `quotaLimits.resetsAt` holds them, to RFC 3339. */
function fromEpochSeconds(v: unknown): string | undefined {
  const seconds = count(v);
  return seconds === undefined ? undefined : new Date(seconds * 1000).toISOString();
}

/**
 * The `system` records with a fact the contract can hold. Each reads counts,
 * durations, categories and model IDs only. Messages, commands, prompts,
 * schedules and hook output on the same records are never read. Any other
 * subtype makes no event.
 */
export function onSystem(rec: Json, base: Base): Observation | null {
  switch (rec['subtype']) {
    case SystemSubtype.ApiError: {
      const error = isObject(rec['error']) ? rec['error'] : {};
      return {
        ...base(EventType.ApiError, 'api error'),
        data: {
          error: defined({ status: httpStatus(error['status']) }),
          retry: defined({
            attempt: count(rec['retryAttempt']),
            max_attempts: count(rec['maxRetries']),
            delay_ms: millis(rec['retryInMs']),
            source: oneOf(rec['source'], retrySources),
          }),
        },
      };
    }
    case SystemSubtype.CompactBoundary: {
      const meta = isObject(rec['compactMetadata']) ? rec['compactMetadata'] : {};
      return {
        ...base(EventType.ContextCompacted, 'context compacted'),
        data: {
          compaction: defined({
            trigger: oneOf(meta['trigger'], triggers),
            pre_tokens: count(meta['preTokens']),
            post_tokens: count(meta['postTokens']),
            duration_ms: millis(meta['durationMs']),
          }),
        },
      };
    }
    case SystemSubtype.StopHookSummary: {
      // Only durationMs is read from each hook. Its command is a command line.
      const durations = Array.isArray(rec['hookInfos'])
        ? rec['hookInfos']
            .map((hook) => (isObject(hook) ? millis(hook['durationMs']) : undefined))
            .filter((ms) => ms !== undefined)
            .slice(0, MAX_HOOK_DURATIONS)
        : undefined;
      const prevented = rec['preventedContinuation'];
      return {
        ...base(EventType.StopHooksRan, 'stop hooks ran'),
        data: {
          hooks: defined({
            count: count(rec['hookCount']),
            durations_ms: durations,
            // The error text is never read, only how many there are.
            error_count: Array.isArray(rec['hookErrors']) ? rec['hookErrors'].length : undefined,
            prevented_continuation: typeof prevented === 'boolean' ? prevented : undefined,
          }),
        },
      };
    }
    case SystemSubtype.ModelRefusalFallback:
      return {
        ...base(EventType.ModelFallback, 'model fallback'),
        data: {
          fallback: defined({
            refusal_category: code(rec['apiRefusalCategory']),
            original_model: code(rec['originalModel']),
            fallback_model: code(rec['fallbackModel']),
          }),
        },
      };
    case SystemSubtype.TurnDuration: {
      // The pending count is the only fact read here. Older versions do not
      // write it, and an event with nothing in it would only add volume.
      const pending = count(rec['pendingBackgroundAgentCount']);
      if (pending === undefined) return null;
      return {
        ...base(EventType.TurnCompleted, 'turn completed'),
        data: { turn: { pending_background_agents: pending } },
      };
    }
    case SystemSubtype.ScheduledTaskFire:
      return {
        ...base(EventType.ScheduledTaskFired, 'scheduled task fired'),
        data: {
          scheduled_task: defined({
            cron_kind: code(rec['cronKind']),
            task_kind: code(rec['taskKind']),
            no_op_streak: count(rec['noOpStreak']),
          }),
        },
      };
    default:
      return null;
  }
}

/**
 * An `assistant` record Claude Code wrote itself after an API error
 * (`isApiErrorMessage: true`, model `<synthetic>`). It is the error the user
 * saw, after any retries. `apiError` and `apiErrorParams` are not read.
 */
export function onApiErrorReply(rec: Json, base: Base): Observation | null {
  if (rec['isApiErrorMessage'] !== true) return null;
  const quota = isObject(rec['quotaLimits']) ? rec['quotaLimits'] : undefined;
  return {
    ...base(EventType.ApiError, 'api error'),
    data: {
      error: defined({
        status: httpStatus(rec['apiErrorStatus']),
        type: code(rec['apiErrorType']),
        category: code(rec['error']),
        stream_cut_cause: code(rec['streamCutCause']),
      }),
      ...(quota && {
        quota: defined({
          status: code(quota['status']),
          rate_limit_type: code(quota['rateLimitType']),
          resets_at: fromEpochSeconds(quota['resetsAt']),
        }),
      }),
    },
  };
}

function httpStatus(v: unknown): number | undefined {
  const status = count(v);
  return status !== undefined && status >= 100 && status <= 599 ? status : undefined;
}
