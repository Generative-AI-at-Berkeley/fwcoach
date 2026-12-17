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

/**
 * Line counts of one file edit, on the tool event that made it. Cursor records
 * them per edit (docs/formats/cursor.md). Counts only: the path and the diff
 * stay on the machine. A count the harness did not record is left out.
 */
export const EditStats = z.object({
  lines_added: z.number().int().nonnegative().optional(),
  lines_removed: z.number().int().nonnegative().optional(),
});
export type EditStats = z.infer<typeof EditStats>;

/** Where a skill is installed. */
export const SkillScope = { User: 'user', Workspace: 'workspace', Plugin: 'plugin' } as const;
export type SkillScope = (typeof SkillScope)[keyof typeof SkillScope];

/** Most skills one snapshot carries, so one machine cannot send a giant event. */
export const MAX_INVENTORY_SKILLS = 500;

/**
 * One installed skill, rule or steering file on `inventory_snapshot`. IDs,
 * names, hashes and dates only: never a path, a description or file contents.
 * The v2 inventory block carries counts only, and skill adoption (BE-3) needs
 * to know which skills are installed.
 */
export const InventorySkill = z.object({
  /** `<plugin>:<name>` for plugin skills, else the name. */
  id: z.string().max(257),
  name: z.string().max(128),
  scope: z.enum([SkillScope.User, SkillScope.Workspace, SkillScope.Plugin]),
  plugin: z.string().max(128).nullable(),
  /** SHA-256 of the definition file, so edited copies are told apart. */
  content_hash: z.string().regex(/^[0-9a-f]{64}$/),
  modified_at: z.iso.datetime({ offset: true }),
});
export type InventorySkill = z.infer<typeof InventorySkill>;

export const FwcoachExt = z.object({
  /** Harness value the pipeline does not accept in `source.ide` yet. */
  harness: HarnessSchema.optional(),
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
  /**
   * A subagent run whose parent session could not be found. It is reported
   * as its own session and never merged into a guessed parent (ADR 0003).
   */
  orphan: z.boolean().optional(),
  credits: CreditUsage.optional(),
  edit: EditStats.optional(),
  /** Installed skills for the event's harness, on `inventory_snapshot` only. */
  skills: z.array(InventorySkill).max(MAX_INVENTORY_SKILLS).optional(),
});
export type FwcoachExt = z.infer<typeof FwcoachExt>;
