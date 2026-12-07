import { z } from 'zod';

import { HarnessSchema } from './harness.js';

/**
 * PROPOSED, NOT ACCEPTED. Fields we have asked Freshworks to add to the v2
 * pipeline (ticket AG-4). Until they are accepted, the collector sends them
 * under `ext.fwcoach`, which the format reserves for additions.
 *
 * Write the proposal in docs/contracts/proposed-fields.md in the same format
 * as the payload document, then keep this schema in step with it.
 */
export const CreditUsage = z.object({
  /** As reported by the harness. Never converted into tokens (ADR 0005). */
  amount: z.number().nonnegative(),
  /** The harness's own unit name, for example "credit" for Kiro. */
  unit: z.string(),
  /** Where the number came from, for example "kiro:messages.jsonl#usage_summary". */
  source: z.string(),
  spent_at: z.iso.datetime({ offset: true }),
});
export type CreditUsage = z.infer<typeof CreditUsage>;

/** Proposed `source.ide` for events the collector emits about itself. */
export const COLLECTOR_IDE = 'fwcoach';

export const FwcoachExt = z.object({
  /** Harness value the pipeline does not accept in `source.ide` yet. */
  harness: HarnessSchema.optional(),
  /** Set on `daemon_heartbeat` and `event_rejected`, which no harness emits. */
  source_ide: z.literal(COLLECTOR_IDE).optional(),
  /**
   * Local only, not in the proposal: it always equals `session.session_id`
   * because subagent events carry the parent's session ID (ADR 0003).
   * Removing it means amending ADR 0003 and the normalizer (AG-2).
   */
  parent_session_id: z.string().optional(),
  /** Set on events emitted from inside a subagent run. */
  is_subagent: z.boolean().optional(),
  /** Stable ID for one subagent run, so its events can be grouped. */
  subagent_id: z.string().optional(),
  credits: CreditUsage.optional(),
});
export type FwcoachExt = z.infer<typeof FwcoachExt>;
