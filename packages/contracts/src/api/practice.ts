import { z } from 'zod';

import { Day, Range } from './common.js';

/**
 * `GET /v1/practice/health`. Draft from X-3 (dashboard). No backend ticket
 * owns the route yet (docs/tickets.md, Not yet owned). It reads
 * `antipattern_finding`, which is engineer x rule x day (docs/data-model.md).
 *
 * It answers "which habits are worth coaching", so it counts engineers per
 * rule and never names them. A finding is a prompt for enablement, not a
 * score, and nothing here can be read as a ranking of people (spec 8).
 */
export const FindingSeverity = {
  Info: 'info',
  Warning: 'warning',
  Critical: 'critical',
} as const;
export type FindingSeverity = (typeof FindingSeverity)[keyof typeof FindingSeverity];

export const FindingSeveritySchema = z.enum([
  FindingSeverity.Info,
  FindingSeverity.Warning,
  FindingSeverity.Critical,
]);

export const PracticeRule = z.strictObject({
  ruleId: z.string(),
  name: z.string(),
  /** One sentence on what the rule detects, from metadata only. */
  description: z.string(),
  /** One sentence on what to try instead. */
  guidance: z.string(),
  severity: FindingSeveritySchema,
  /** Distinct engineers with at least one finding for this rule in the range. */
  engineers: z.number().int().nonnegative(),
  /** Findings for this rule in the range. */
  findings: z.number().int().nonnegative(),
  trend: z.array(z.strictObject({ day: Day, engineers: z.number().int().nonnegative() })),
  departments: z.array(
    z.strictObject({
      orgUnitId: z.string(),
      name: z.string(),
      engineers: z.number().int().nonnegative(),
    }),
  ),
});
export type PracticeRule = z.infer<typeof PracticeRule>;

/**
 * Distinct engineers across all rules. Per-rule counts cannot be summed (one
 * engineer can trip several rules), so the API counts these itself. The three
 * counts that depend on evaluated days are null when `dataThrough` is null:
 * nothing was checked, which is not the same as zero findings.
 */
export const PracticeTotals = z.strictObject({
  /** Engineers the caller may see (their subtree, or everyone for an admin). */
  engineersInScope: z.number().int().nonnegative(),
  /** Had at least one session in the range. Findings can only come from them. */
  activeEngineers: z.number().int().nonnegative().nullable(),
  /** Had at least one finding of any rule in the range. */
  engineersWithFindings: z.number().int().nonnegative().nullable(),
  /** Had at least one finding of a critical rule in the range. */
  engineersWithCritical: z.number().int().nonnegative().nullable(),
  /** Distinct engineers with any finding, per day. */
  trend: z.array(
    z.strictObject({ day: Day, engineersWithFindings: z.number().int().nonnegative() }),
  ),
});
export type PracticeTotals = z.infer<typeof PracticeTotals>;

export const PracticeHealth = z.strictObject({
  range: Range,
  /**
   * Last day the rules were evaluated. Days after it in the range are not
   * counted yet. Null when no day in the range was evaluated, and then
   * `rules` is empty.
   */
  dataThrough: Day.nullable(),
  totals: PracticeTotals,
  /** Every rule that was evaluated, including ones with no findings. Sorted by rule name. */
  rules: z.array(PracticeRule),
});
export type PracticeHealth = z.infer<typeof PracticeHealth>;
