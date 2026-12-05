import { createHash } from 'node:crypto';

import { EventType, type Harness, type InventorySkill } from '@fwcoach/contracts';

import type {
  CollectContext,
  CollectResult,
  DetectResult,
  HarnessAdapter,
  Observation,
} from '../adapters/types.js';
import type { InstalledSkill, SkillScanner } from './inventory.js';
import { dedupeSkills } from './scanners.js';

export interface InventoryAdapterOptions {
  scanner: SkillScanner;
  /** Part of the event ID: two machines with the same skills must not share one. */
  deviceId: string;
  /** Repos to look in for workspace-scope skills. */
  workspaceRoots?: readonly string[];
  /** For tests. */
  now?: () => Date;
}

/**
 * Emits `inventory_snapshot` for one harness: once a day, and as soon as the
 * installed skills change. It runs through the daemon like any adapter, so it
 * is normalized, policy-checked and buffered the same way.
 *
 * `data.inventory` has the v2 counts. The skills themselves go in
 * `ext.fwcoach.skills` (proposed, docs/contracts/proposed-fields.md): IDs,
 * names, hashes and dates, never a path or a description.
 *
 * The cursor holds the UTC day and the hash of the last skill set sent.
 */
export class InventoryAdapter implements HarnessAdapter {
  readonly harness: Harness;
  private last: { day: string; hash: string } | undefined;

  constructor(private readonly options: InventoryAdapterOptions) {
    this.harness = options.scanner.harness;
  }

  async detect(): Promise<DetectResult> {
    const skills = await this.options.scanner.scan(this.roots()).catch(() => []);
    return {
      installed: skills.length > 0,
      formats: skills.length > 0 ? ['inventory'] : [],
      warnings: [],
    };
  }

  async collect(ctx: CollectContext): Promise<CollectResult> {
    const skills = dedupeSkills(await this.options.scanner.scan(this.roots()))
      .map(toInventorySkill)
      .sort((a, b) => a.id.localeCompare(b.id) || a.content_hash.localeCompare(b.content_hash));
    const now = (this.options.now ?? (() => new Date()))();
    const day = now.toISOString().slice(0, 10);
    const hash = createHash('sha256').update(JSON.stringify(skills)).digest('hex');

    const since = ctx.since ?? (this.last && { day: this.last.day, hash: this.last.hash });
    const cursor = { day, hash };
    if (skills.length === 0 || (since?.['day'] === day && since['hash'] === hash)) {
      return { observations: [], cursor: since ?? {} };
    }
    this.last = cursor;
    return { observations: [this.snapshot(skills, now, day, hash)], cursor };
  }

  private snapshot(skills: InventorySkill[], now: Date, day: string, hash: string): Observation {
    const rules: Record<string, number> = { user: 0, workspace: 0, plugin: 0 };
    for (const skill of skills) rules[skill.scope] = (rules[skill.scope] ?? 0) + 1;
    const plugins = new Set(skills.flatMap((s) => (s.plugin === null ? [] : [s.plugin])));
    return {
      type: EventType.InventorySnapshot,
      // A snapshot describes the moment it was taken, so this is collection
      // time on purpose. The event ID uses only the day and the skill set, so
      // repeating the same snapshot that day is de-duplicated upstream.
      occurredAt: now.toISOString(),
      sourceKey: [this.options.deviceId, 'inventory', day, hash],
      msg: `inventory snapshot: ${skills.length} skills`,
      session: { sessionId: null },
      skills,
      data: { inventory: { ide: this.harness, n_plugins: plugins.size, rules } },
    };
  }

  private roots(): readonly string[] {
    return this.options.workspaceRoots ?? [];
  }
}

function toInventorySkill(skill: InstalledSkill): InventorySkill {
  return {
    id: skill.id,
    name: skill.name,
    scope: skill.scope,
    plugin: skill.plugin,
    content_hash: skill.contentHash,
    modified_at: skill.modifiedAt,
  };
}
