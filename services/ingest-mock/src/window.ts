/**
 * The occurred_at range ingest accepts. Every distinct month in a batch can
 * create a partition, so without a bound one upload dated 2100 to 2149 would
 * create 50. Older than the 13-month detail window (ADR 0006) would land in
 * a month retention already dropped. A day ahead allows for clock skew.
 */
const ACCEPTED_MONTHS_BACK = 13;
const ACCEPTED_MS_AHEAD = 24 * 60 * 60 * 1000;

export function outsideWindow(occurredAt: string, now: Date): boolean {
  const at = new Date(occurredAt).getTime();
  return at < monthsBefore(now, ACCEPTED_MONTHS_BACK) || at > now.getTime() + ACCEPTED_MS_AHEAD;
}

// The same day and time `months` earlier, clamped to the last day of a
// shorter month. setUTCMonth alone turns "Nov 31" into Dec 1.
function monthsBefore(now: Date, months: number): number {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() - months;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const shifted = new Date(now);
  shifted.setUTCFullYear(year, month, Math.min(now.getUTCDate(), lastDay));
  return shifted.getTime();
}
