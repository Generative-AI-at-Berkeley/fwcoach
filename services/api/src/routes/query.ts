import { api } from '@fwcoach/contracts';
import { z } from 'zod';

const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 30;
/** A year and a day, so "the last year" works across a leap day. */
const MAX_DAYS = 366;

/** UTC days. `from` inclusive, `to` exclusive (docs/api.md, Conventions). */
export interface DayRange {
  from: string;
  to: string;
}

export const RANGE_PROBLEM =
  'Invalid date range. Send from and to as YYYY-MM-DD, with from before to and at most 366 days apart.';
export const CURSOR_PROBLEM =
  'Invalid cursor. Send the nextCursor from the previous page unchanged, or leave it out for the first page.';

const RangeQuery = z.looseObject({ from: api.Day.optional(), to: api.Day.optional() });

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * Reads `?from&to`. With neither, the last 30 days including today. Returns
 * null for anything a route should answer with 400.
 */
export function parseRange(query: unknown, now: Date = new Date()): DayRange | null {
  const parsed = RangeQuery.safeParse(query);
  if (!parsed.success) return null;

  const tomorrow = Date.parse(utcDay(now.getTime())) + DAY_MS;
  const to = parsed.data.to === undefined ? tomorrow : Date.parse(parsed.data.to);
  const from =
    parsed.data.from === undefined ? to - DEFAULT_DAYS * DAY_MS : Date.parse(parsed.data.from);
  if (from >= to || to - from > MAX_DAYS * DAY_MS) return null;
  return { from: utcDay(from), to: utcDay(to) };
}

/** The last day inside the range. Access to a person is judged as of this day. */
export function lastDay(range: DayRange): Date {
  return new Date(Date.parse(range.to) - DAY_MS);
}

/** Cursors are opaque to clients: base64url JSON of the last row's sort key. */
export function encodeCursor(key: unknown): string {
  return Buffer.from(JSON.stringify(key)).toString('base64url');
}

export const CursorResult = { Absent: 'absent', Invalid: 'invalid' } as const;
export type CursorResult = (typeof CursorResult)[keyof typeof CursorResult];

/** Reads `?cursor` with the page's own key schema. */
export function parseCursor<S extends z.ZodType>(
  query: unknown,
  schema: S,
): z.infer<S> | CursorResult {
  const raw = z.looseObject({ cursor: z.string().optional() }).safeParse(query);
  if (!raw.success) return CursorResult.Invalid;
  if (raw.data.cursor === undefined) return CursorResult.Absent;
  try {
    const key = schema.safeParse(
      JSON.parse(Buffer.from(raw.data.cursor, 'base64url').toString('utf8')),
    );
    return key.success ? key.data : CursorResult.Invalid;
  } catch (error) {
    if (error instanceof SyntaxError) return CursorResult.Invalid;
    throw error;
  }
}
