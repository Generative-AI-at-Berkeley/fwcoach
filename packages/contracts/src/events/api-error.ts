import { z } from 'zod';

const count = z.number().int().nonnegative();
// A category or code the harness names, for example `rate_limit_error`. Never error text.
const code = z.string().max(128);

/** What Claude Code was retrying when it wrote the error. */
export const ApiRetrySource = {
  Request: 'request_retry',
  Connection: 'connection_retry',
} as const;
export type ApiRetrySource = (typeof ApiRetrySource)[keyof typeof ApiRetrySource];

/**
 * PROPOSED (AG-4). A model API request that failed. Claude Code writes one per
 * retry it schedules (with `retry`) and one when it gives up and shows the
 * error (without `retry`). Every key is optional: a key the harness did not
 * record is left out, never 0. The error message is never read.
 */
export const ApiErrorData = z.object({
  error: z.object({
    /** HTTP status of the failed request. */
    status: z.number().int().min(100).max(599).optional(),
    /** The API's error type, for example `rate_limit_error`. */
    type: code.optional(),
    /** The harness's error class, for example `rate_limit` or `server_error`. */
    category: code.optional(),
    /** Why the response stream stopped, for example `stream_suspended`. */
    stream_cut_cause: code.optional(),
  }),
  retry: z
    .object({
      /** Which retry this is, from 1. */
      attempt: count.optional(),
      max_attempts: count.optional(),
      /** Wait before the retry. */
      delay_ms: z.number().nonnegative().optional(),
      source: z.enum([ApiRetrySource.Request, ApiRetrySource.Connection]).optional(),
    })
    .optional(),
  /** The rate limit that refused the request. */
  quota: z
    .object({
      /** For example `rejected`. */
      status: code.optional(),
      /** Which limit, for example `five_hour` or `seven_day`. */
      rate_limit_type: code.optional(),
      resets_at: z.iso.datetime({ offset: true }).optional(),
    })
    .optional(),
});
export type ApiErrorData = z.infer<typeof ApiErrorData>;
