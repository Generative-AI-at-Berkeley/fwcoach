import { createHash } from 'node:crypto';

import {
  EventType,
  MAX_INVENTORY_SKILLS,
  SkillScope,
  type Harness,
  type InventorySkill,
} from '@fwcoach/contracts';

import type {
  CollectContext,
  CollectResult,
  DetectResult,
  HarnessAdapter,
  Observation,
} from '../adapters/types.js';
import type { Logger } from '../logger.js';
import type { InstalledSkill, SkillScanner } from './inventory.js';
import { dedupeSkills } from './scanners.js';

export interface InventoryAdapterOptions {
  scanner: SkillScanner;
  /** Part of the event ID: two machines with the same skills must not share one. */
  deviceId: string;
  /** Repos to look in for workspace-scope skills. Unset means none are scanned. */
  workspaceRoots?: readonly string[];
  logger?: Pick<Logger, 'warn'>;
  /** For tests. */
  now?: () => Date;
}

/** What the cursor keeps: the UTC day and hash of the last set sent, and the hash before it. */
interface InventoryState {
  day: string;
  hash: string;
  prev: string;
}

/** The previous hash of the first snapshot, so its event ID is fixed too. */
const NONE = 'none';

/**
 * Emits `inventory_snapshot` for one harness: once a day, as soon as the
 * installed skills change, and once with an empty list when the last skill
 * is removed. It runs through the daemon like any adapter, so it is
 * normalized, policy-checked and buffered the same way.
 *
 * `data.inventory` has the v2 counts. The skills themselves go in
 * `ext.fwcoach.skills` (docs/contracts/proposed-fields.md): IDs, names,
 * hashes and dates, never a path or a description.
 */
export class InventoryAdapter implements HarnessAdapter {
  readonly harness: Harness;
  /** Its own cursor key, so it never overwrites the session adapter's (#66). */
  readonly cursorKey: string;
  private last: InventoryState | undefined;

  constructor(private readonly options: InventoryAdapterOptions) {
    this.harness = options.scanner.harness;
    this.cursorKey = `${this.harness}:inventory`;
  }

  /**
   * No scan here: the daemon calls this every pass and collect() scans anyway.
   * Always installed, so collect() can still report a set dropping to zero.
   */
  detect(): Promise<DetectResult> {
    return Promise.resolve({ installed: true, formats: ['inventory'], warnings: [] });
  }

  async collect(ctx: CollectContext): Promise<CollectResult> {
    const saved = decode(ctx.since) ?? this.last;
    let skills: InventorySkill[];
    try {
      skills = this.publicSkills(await this.options.scanner.scan(this.roots()));
    } catch (error) {
      // A failed scan says nothing about what is installed. Send nothing, keep the cursor.
      this.options.logger?.warn(
        { harness: this.harness, error: errorName(error) },
        'skill scan failed',
      );
      return { observations: [], cursor: encode(saved) };
    }
    const now = (this.options.now ?? (() => new Date()))();
    const day = now.toISOString().slice(0, 10);
    const hash = createHash('sha256').update(JSON.stringify(skills)).digest('hex');

    let prev: string;
    if (saved === undefined) {
      // Nothing installed and nothing ever sent: nothing to report.
      if (skills.length === 0) return { observations: [], cursor: {} };
      prev = NONE;
    } else if (saved.hash === hash) {
      if (saved.day === day) return { observations: [], cursor: encode(saved) };
      if (skills.length === 0) {
        // Already reported empty. Keep the day current without sending again.
        this.last = { ...saved, day };
        return { observations: [], cursor: encode(this.last) };
      }
      prev = saved.prev;
    } else {
      // The previous hash goes into the event ID, so A, then B, then A again
      // on one day gives three IDs and the third is not dropped as a repeat.
      prev = saved.hash;
    }
    const state: InventoryState = { day, hash, prev };
    this.last = state;
    return { observations: [this.snapshot(skills, now, state)], cursor: encode(state) };
  }

  private publicSkills(found: InstalledSkill[]): InventorySkill[] {
    const all = dedupeSkills(found)
      .map(toInventorySkill)
      .sort((a, b) => a.id.localeCompare(b.id) || a.content_hash.localeCompare(b.content_hash));
    if (all.length > MAX_INVENTORY_SKILLS) {
      this.options.logger?.warn(
        { harness: this.harness, found: all.length, sent: MAX_INVENTORY_SKILLS },
        'skill inventory over the cap, sending the first entries',
      );
    }
    return all.slice(0, MAX_INVENTORY_SKILLS);
  }

  private snapshot(skills: InventorySkill[], now: Date, state: InventoryState): Observation {
    const rules: Partial<Record<SkillScope, number>> = {
      [SkillScope.User]: 0,
      [SkillScope.Plugin]: 0,
    };
    // Workspace skills are counted only when repos were scanned. Otherwise the
    // count is not measured, so it is left out rather than sent as 0.
    if (this.roots().length > 0) rules[SkillScope.Workspace] = 0;
    for (const skill of skills) rules[skill.scope] = (rules[skill.scope] ?? 0) + 1;
    const plugins = new Set(skills.flatMap((s) => (s.plugin === null ? [] : [s.plugin])));
    return {
      type: EventType.InventorySnapshot,
      // A snapshot describes the moment it was taken, so this is collection
      // time on purpose. The event ID uses the day and the skill sets, so the
      // same snapshot repeated that day is de-duplicated upstream.
      occurredAt: now.toISOString(),
      sourceKey: [this.options.deviceId, 'inventory', state.day, state.prev, state.hash],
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

function encode(state: InventoryState | undefined): Record<string, string> {
  return state === undefined ? {} : { day: state.day, hash: state.hash, prev: state.prev };
}

function decode(cursor: CollectContext['since']): InventoryState | undefined {
  const day = cursor?.['day'];
  const hash = cursor?.['hash'];
  const prev = cursor?.['prev'];
  if (typeof day !== 'string' || typeof hash !== 'string') return undefined;
  return { day, hash, prev: typeof prev === 'string' ? prev : NONE };
}

/** The error's code or class name. Never its message, which can hold a path. */
function errorName(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const value: unknown = error.code;
    if (typeof value === 'string') return value;
  }
  return error instanceof Error ? error.name : 'unknown';
}
