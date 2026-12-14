import type { DayRange } from '@/lib/range';
import { eachDay } from '@/lib/range';

/** The last day of a range, as the mock's "data through" date. */
export function lastDay(range: DayRange): string | null {
  return eachDay(range).at(-1) ?? null;
}

/** A level at given dates, joined by straight lines and held flat outside them. */
export type Curve = readonly (readonly [string, number])[];

const at = (day: string) => Date.parse(`${day}T00:00:00Z`);

export function curveLevel(points: Curve, day: string): number {
  const t = at(day);
  const first = points[0];
  const last = points.at(-1);
  if (!first || !last) return 0;
  if (t <= at(first[0])) return first[1];
  if (t >= at(last[0])) return last[1];
  for (let i = 1; i < points.length; i += 1) {
    const [d1, v1] = points[i] ?? last;
    const [d0, v0] = points[i - 1] ?? first;
    if (t <= at(d1)) return v0 + ((v1 - v0) * (t - at(d0))) / (at(d1) - at(d0));
  }
  return last[1];
}

/** Weekends are quiet, as they are in real usage. */
export function weekendFactor(day: string): number {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return weekday === 0 || weekday === 6 ? 0.4 : 1;
}
