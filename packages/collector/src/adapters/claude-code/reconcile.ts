import { EventType, type TelemetryEvent } from '@fwcoach/contracts';

const CLASSES = ['input', 'output', 'cache_read', 'cache_write'] as const;
type TokenClass = (typeof CLASSES)[number];
export type TokenTotals = Record<TokenClass, number>;

const zero = (): TokenTotals => ({ input: 0, output: 0, cache_read: 0, cache_write: 0 });

/**
 * Token totals per session from token_usage events. A Claude Code parent
 * transcript does not include its subagents' usage (docs/formats/claude-code.md),
 * so each subagent's tokens are added to its parent's session here. An
 * orphan has no parent and keeps its own session.
 */
export function sessionTotals(events: readonly TelemetryEvent[]): Map<string, TokenTotals> {
  const totals = new Map<string, TokenTotals>();
  for (const event of events) {
    if (event.event_type !== EventType.TokenUsage) continue;
    const session = event.ext.fwcoach?.parent_session_id ?? event.session.session_id;
    if (session === null) continue;
    const sum = totals.get(session) ?? zero();
    for (const name of CLASSES) sum[name] += event.data.tokens[name] ?? 0;
    totals.set(session, sum);
  }
  return totals;
}

// cost-state names for the same classes.
const COST_STATE: Record<TokenClass, string> = {
  input: 'inputTokens',
  output: 'outputTokens',
  cache_read: 'cacheReadInputTokens',
  cache_write: 'cacheCreationInputTokens',
};

/**
 * Claude Code's own count for one process, from a `cost-state` record,
 * summed over models. It also counts side requests that are in no
 * transcript, so it can only confirm sessions that made none.
 */
export function costStateTotals(record: unknown): TokenTotals | null {
  const usage = (record as { modelUsage?: unknown } | null)?.modelUsage;
  if (typeof usage !== 'object' || usage === null) return null;
  const sum = zero();
  for (const model of Object.values(usage as Record<string, Record<string, unknown>>)) {
    for (const name of CLASSES) {
      const value = model[COST_STATE[name]];
      if (typeof value === 'number') sum[name] += value;
    }
  }
  return sum;
}

export interface Reconciliation {
  ok: boolean;
  classes: Record<TokenClass, { expected: number; actual: number; diffPct: number }>;
  /** One line per class out of tolerance, saying by how much. */
  problems: string[];
}

/** Compares counted totals with an independent count, class by class. */
export function reconcile(
  actual: TokenTotals,
  expected: TokenTotals,
  tolerance = 0.01,
): Reconciliation {
  const classes = {} as Reconciliation['classes'];
  const problems: string[] = [];
  for (const name of CLASSES) {
    const diff = Math.abs(actual[name] - expected[name]);
    const diffPct = expected[name] === 0 ? (diff === 0 ? 0 : Infinity) : diff / expected[name];
    classes[name] = { expected: expected[name], actual: actual[name], diffPct };
    if (diffPct > tolerance) {
      problems.push(
        `${name} off by ${(diffPct * 100).toFixed(2)}%: counted ${actual[name]}, expected ${expected[name]}`,
      );
    }
  }
  return { ok: problems.length === 0, classes, problems };
}
