import { z } from 'zod';

import { HarnessSchema } from '../harness.js';
import { Cost, Coverage, Day, Distribution, Measured, Range } from './common.js';

/**
 * `GET /v1/org/{orgUnitId}/overview`. Draft from X-3 (dashboard). BE-3 owns
 * the final shape, BE-4 owns the cost fields.
 */
export const HarnessUsage = z.strictObject({
  harness: HarnessSchema,
  activeEngineers: z.number().int().nonnegative(),
  sessions: z.number().int().nonnegative(),
  tokens: Measured,
  tokenCoverage: Coverage,
  /** Kiro reports credits. Never converted to tokens (ADR 0005). */
  credits: Measured,
  cost: Cost,
});
export type HarnessUsage = z.infer<typeof HarnessUsage>;

export const OrgOverview = z.strictObject({
  orgUnit: z.strictObject({ id: z.string(), name: z.string() }),
  range: Range,
  /** Last day with a finished rollup. */
  dataThrough: Day.nullable(),
  engineers: z.number().int().nonnegative(),
  activeEngineers: z.number().int().nonnegative(),
  harnesses: z.array(HarnessUsage),
  cost: Cost,
  sessionsPerEngineer: Distribution,
  /** Share of session tokens spent in subagents (ADR 0003). */
  subagentShare: Coverage.nullable(),
});
export type OrgOverview = z.infer<typeof OrgOverview>;

/**
 * `GET /v1/org/{orgUnitId}/trend`. Org totals per UTC day, for the usage
 * trend on the org overview. Same access and scope as the overview. Totals
 * only: nothing in it names or orders a person (spec 8).
 */
export const OrgTrendDay = z.strictObject({
  day: Day,
  /** Engineers with any usage or session that day. */
  activeEngineers: z.number().int().nonnegative(),
  /** Sessions started that day. A session that runs past midnight counts once, on its first day. */
  sessions: z.number().int().nonnegative(),
  tokens: Measured,
  /** Kiro reports credits. Never converted to tokens (ADR 0005). */
  credits: Measured,
  cost: Cost,
});
export type OrgTrendDay = z.infer<typeof OrgTrendDay>;

export const OrgTrend = z.strictObject({
  orgUnit: z.strictObject({ id: z.string(), name: z.string() }),
  range: Range,
  /** Last day with a finished rollup. */
  dataThrough: Day.nullable(),
  /**
   * Every day in the range with a finished rollup, oldest first. A day the
   * rollup has not reached is left out, never sent as zeros.
   */
  days: z.array(OrgTrendDay),
});
export type OrgTrend = z.infer<typeof OrgTrend>;
