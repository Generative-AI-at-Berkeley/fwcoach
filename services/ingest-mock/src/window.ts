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
  const earliest = new Date(now);
  earliest.setUTCMonth(earliest.getUTCMonth() - ACCEPTED_MONTHS_BACK);
  return at < earliest.getTime() || at > now.getTime() + ACCEPTED_MS_AHEAD;
}
