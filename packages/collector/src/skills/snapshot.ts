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
import type { DeviceIdentity } from '../daemon.js';
import type { Logger } from '../logger.js';
import type { InstalledSkill, SkillScanner } from './inventory.js';
import { dedupeSkills } from './scanners.js';

export interface InventoryAdapterOptions {
  scanner: SkillScanner;
  /**
   * Its ID is part of the event ID, so two machines with the same skills do
   * not share one. Asked on every snapshot, because registering again can
   * change it.
   */
  device: Pick<DeviceIdentity, 'id'>;
  /** Repos to look in for workspace-scope skills. Unset means none are scanned. */
  workspaceRoots?: readonly string[];
  logger?: Pick<Logger, 'warn'>;
  /** For tests. */
  now?: () => Date;
}

/**
 * What the cursor keeps: the UTC day and hash of the last set sent, and how
 * many changes were sent before it that day. The count goes into the event ID,
 * so every change in a day gets its own ID even when a set comes back.
 */
interface InventoryState {
  day: string;
  hash: string;
  seq: number;
}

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
    let complete: SkillScope[];
    try {
      ({ skills, complete } = this.publicSkills(await this.options.scanner.scan(this.roots())));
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

    let seq: number;
    if (saved === undefined) {
      // Nothing installed and nothing ever sent: nothing to report.
      if (skills.length === 0) return { observations: [], cursor: {} };
      seq = 0;
    } else if (saved.hash === hash) {
      if (saved.day === day) return { observations: [], cursor: encode(saved) };
      if (skills.length === 0) {
        // Already reported empty. Keep the day current without sending again.
        this.last = { ...saved, day };
        return { observations: [], cursor: encode(this.last) };
      }
      // The daily repeat of an unchanged set: the first snapshot of a new day.
      seq = 0;
    } else {
      // A change. A set seen earlier today (A, B, A, B) still gets a new ID,
      // so upstream never drops it as a repeat.
      seq = saved.day === day ? saved.seq + 1 : 0;
    }
    // Before the state moves, so a device with no ID yet sends this snapshot later.
    const deviceId = await this.options.device.id();
    const state: InventoryState = { day, hash, seq };
    this.last = state;
    return {
      observations: [this.snapshot(skills, complete, now, state, deviceId)],
      cursor: encode(state),
    };
  }

  /**
   * The skills to send, and the scopes they list in full. A scan that
   * succeeds read every user and plugin skill, so those are complete unless
   * the cap cut the list. Workspace never is: only the configured repos are
   * scanned, and a skill in any other repo is still installed.
   */
  private publicSkills(found: InstalledSkill[]): {
    skills: InventorySkill[];
    complete: SkillScope[];
  } {
    const all = dedupeSkills(found)
      .map(toInventorySkill)
      .sort((a, b) => a.id.localeCompare(b.id) || a.content_hash.localeCompare(b.content_hash));
    if (all.length > MAX_INVENTORY_SKILLS) {
      this.options.logger?.warn(
        { harness: this.harness, found: all.length, sent: MAX_INVENTORY_SKILLS },
        'skill inventory over the cap, sending the first entries',
      );
      return { skills: all.slice(0, MAX_INVENTORY_SKILLS), complete: [] };
    }
    return { skills: all, complete: [SkillScope.User, SkillScope.Plugin] };
  }

  private snapshot(
    skills: InventorySkill[],
    complete: SkillScope[],
    now: Date,
    state: InventoryState,
    deviceId: string,
  ): Observation {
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
      // same snapshot re-sent that day is de-duplicated upstream.
      occurredAt: now.toISOString(),
      sourceKey: [deviceId, 'inventory', state.day, state.seq, state.hash],
      msg: `inventory snapshot: ${skills.length} skills`,
      session: { sessionId: null },
      skills,
      completeSkillScopes: complete,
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

function encode(state: InventoryState | undefined): Record<string, string | number> {
  return state === undefined ? {} : { day: state.day, hash: state.hash, seq: state.seq };
}

function decode(cursor: CollectContext['since']): InventoryState | undefined {
  const day = cursor?.['day'];
  const hash = cursor?.['hash'];
  const seq = cursor?.['seq'];
  if (typeof day !== 'string' || typeof hash !== 'string') return undefined;
  return { day, hash, seq: typeof seq === 'number' && Number.isInteger(seq) && seq >= 0 ? seq : 0 };
}

/** The error's code or class name. Never its message, which can hold a path. */
function errorName(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const value: unknown = error.code;
    if (typeof value === 'string') return value;
  }
  return error instanceof Error ? error.name : 'unknown';
}
