import { z } from 'zod';

/**
 * Building blocks shared by every query API response (docs/api.md,
 * Conventions). They live here so the API and the dashboard parse the same
 * definition and a mismatch fails a test, not a demo.
 */

/** A UTC day, `YYYY-MM-DD`. */
export const Day = z.iso.date();

/** Share of the underlying data that was actually measured, 0 to 1. */
export const Coverage = z.number().min(0).max(1);

/**
 * A count the source may not record. `null` means not measured, which is
 * different from a measured zero (AGENTS.md, Collector).
 */
export const Measured = z.number().nonnegative().nullable();

/** What a `price_book` row prices (ADR 0005). */
export const PriceKind = { Token: 'token', Credit: 'credit', Gpu: 'gpu' } as const;
export type PriceKind = (typeof PriceKind)[keyof typeof PriceKind];

export const PriceUnit = {
  Per1mTokens: 'per_1m_tokens',
  PerCredit: 'per_credit',
  PerGpuHour: 'per_gpu_hour',
} as const;
export type PriceUnit = (typeof PriceUnit)[keyof typeof PriceUnit];

export const TokenClass = {
  Input: 'input',
  Output: 'output',
  CacheRead: 'cache_read',
  CacheWrite: 'cache_write',
} as const;
export type TokenClass = (typeof TokenClass)[keyof typeof TokenClass];

/**
 * Why usage has no cost, as the rollup job records it per row
 * (`request_rollup_daily.cost_unpriced_reason`).
 */
export const UnpricedReason = {
  NoPriceForModel: 'no_price_for_model',
  NoCreditRate: 'no_credit_rate',
  NoGpuConfig: 'no_gpu_config',
  /** The rollup row has no credits and no per-class token counts to price. */
  UsageNotMeasured: 'usage_not_measured',
} as const;
export type UnpricedReason = (typeof UnpricedReason)[keyof typeof UnpricedReason];

/** An exact decimal, as Postgres prints `numeric`. Money in a line item never passes through a float. */
export const DecimalString = z.string().regex(/^\d+(\.\d+)?$/);

/**
 * One line of `?explain=true`: a `price_book` row and the usage it priced
 * in the cost total it sits under. The lines' `costUsd` add up exactly to
 * that total; the total's `costUsd` is the same sum as a JSON number.
 */
export const CostLine = z.strictObject({
  price: z.strictObject({
    id: z.string(),
    kind: z.enum([PriceKind.Token, PriceKind.Credit, PriceKind.Gpu]),
    /** A model ID for token, a provider for credit, a deployment for gpu. */
    key: z.string(),
    tokenClass: z
      .enum([TokenClass.Input, TokenClass.Output, TokenClass.CacheRead, TokenClass.CacheWrite])
      .nullable(),
    unit: z.enum([PriceUnit.Per1mTokens, PriceUnit.PerCredit, PriceUnit.PerGpuHour]),
    unitPriceUsd: DecimalString,
    source: z.string(),
    effectiveFrom: Day,
    effectiveTo: Day.nullable(),
  }),
  /** Tokens, credits or GPU seconds, in the unit the price is quoted for. */
  quantity: DecimalString,
  costUsd: DecimalString,
});
export type CostLine = z.infer<typeof CostLine>;

/**
 * Every cost carries its coverage. `costUsd` is null when nothing could be
 * priced. `unpricedReason` is only ever present with a null `costUsd`: the
 * reason recorded for most of the unpriced requests. It is absent when no
 * row has a reason yet, such as usage the rollup job has not priced.
 * `explain` is present only when the request asked for `?explain=true`,
 * sorted by price id.
 */
export const Cost = z
  .strictObject({
    costUsd: z.number().nonnegative().nullable(),
    costCoverage: Coverage,
    unpricedReason: z.enum(UnpricedReason).optional(),
    explain: z.array(CostLine).optional(),
  })
  .refine((cost) => cost.unpricedReason === undefined || cost.costUsd === null, {
    error: 'unpricedReason is only sent with a null costUsd.',
    path: ['unpricedReason'],
  });
export type Cost = z.infer<typeof Cost>;

/**
 * How a per-person metric is spread across a group. Routes return this
 * instead of a list of people, so nothing can be read as a ranking (spec 8).
 */
export const Distribution = z.strictObject({
  p50: z.number().nullable(),
  p90: z.number().nullable(),
  buckets: z.array(
    z.strictObject({ from: z.number(), to: z.number(), engineers: z.number().int() }),
  ),
});

/** A person in a management chain, for breadcrumbs. */
export const PersonRef = z.strictObject({ id: z.string(), name: z.string() });

/** A date range as the API echoes it back: `from` inclusive, `to` exclusive. */
export const Range = z.strictObject({ from: Day, to: Day });

/**
 * The error body for every non-2xx response, `application/problem+json`
 * (RFC 9457). `type` and `title` are optional so a client still parses a body
 * from a service that only sends `status` and `detail`.
 */
export const Problem = z.looseObject({
  type: z.string().optional(),
  title: z.string().optional(),
  status: z.number().int(),
  detail: z.string(),
  /** Same value as the X-Request-ID response header and the server's log line. */
  requestId: z.string().optional(),
});
export type Problem = z.infer<typeof Problem>;

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

const STATUS_TITLES: Readonly<Record<number, string>> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  408: 'Request Timeout',
  413: 'Content Too Large',
  415: 'Unsupported Media Type',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

/**
 * Builds the problem body every service and the dashboard proxy send. With
 * `type: about:blank` the title must be the status phrase (RFC 9457 4.2.1),
 * so callers only choose the status and the sentence in `detail`. The detail
 * is shown to people: say what broke and what to do, never internals.
 * `requestId` is the X-Request-ID of the request that failed, so a person can
 * quote it and an operator can find the log line.
 */
export function problem(status: number, detail: string, requestId?: string): Problem {
  const title = STATUS_TITLES[status] ?? (status >= 500 ? 'Server Error' : 'Client Error');
  return requestId === undefined
    ? { type: 'about:blank', title, status, detail }
    : { type: 'about:blank', title, status, detail, requestId };
}

/**
 * Problems a client branches on, so it never has to match `detail` text.
 * Every other problem is `about:blank`.
 */
export const ProblemType = {
  /** `/v1/practice/health` has no rules to evaluate (docs/tickets.md, Practice findings). */
  RuleCatalogMissing: 'urn:fwcoach:problem:rule-catalog-missing',
} as const;
export type ProblemType = (typeof ProblemType)[keyof typeof ProblemType];

// RFC 9457 3.1.3: with a type of its own, the title names the type, not the status.
const PROBLEM_TYPE_TITLES: Readonly<Record<ProblemType, string>> = {
  [ProblemType.RuleCatalogMissing]: 'No practice rules installed',
};

/** `problem()` for one of the `ProblemType`s. */
export function typedProblem(
  type: ProblemType,
  status: number,
  detail: string,
  requestId?: string,
): Problem {
  return { ...problem(status, detail, requestId), type, title: PROBLEM_TYPE_TITLES[type] };
}
