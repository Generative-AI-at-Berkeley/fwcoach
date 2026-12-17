import { EventType, Harness } from '@fwcoach/contracts';

import type { Cursor, HarnessAdapter, Observation } from '../adapters/types.js';
import type { InstalledSkill } from './inventory.js';

/**
 * `fwcoach skills`: which installed skills you use most and which you never
 * use, worked out on this machine with no network (spec 6.4, "dead weight").
 *
 * Usage comes from the harness's own session files. Only harnesses whose
 * adapter records skill invocations get a never-used list. For the rest the
 * report says usage is not measured, because "no invocations seen" there would
 * be a guess, not a measurement.
 */

/**
 * Passes over the session files before giving up on the rest. An adapter may
 * hold a file back for a pass (Claude Code waits up to five for a meta.json
 * that is still being written), so one pass can miss invocations.
 */
const MAX_PASSES = 10;

/** Harnesses whose adapters emit skill invocations today. */
const USAGE_MEASURED: ReadonlySet<Harness> = new Set([Harness.ClaudeCode]);

interface SkillUsage {
  skill: InstalledSkill;
  /** Invocations seen in session files still on disk. Null when not measured. */
  uses: number | null;
}

export interface SkillReport {
  installed: number;
  byHarness: Partial<Record<Harness, number>>;
  /** Measured skills with at least one use, most used first. */
  used: SkillUsage[];
  /** Measured skills with no use seen. */
  neverUsed: SkillUsage[];
  /** Installed skills for harnesses whose usage is not measured. */
  notMeasured: Partial<Record<Harness, number>>;
}

/**
 * Invocation counts by skill ID, from every adapter's events for its whole
 * history on disk. Reads local files only. Nothing is buffered or uploaded.
 */
export async function countInvocations(
  adapters: readonly HarnessAdapter[],
  signal: AbortSignal,
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  for (const adapter of adapters) {
    if (!USAGE_MEASURED.has(adapter.harness)) continue;
    const detected = await adapter.detect();
    if (!detected.installed) continue;
    for (const observation of await readAll(adapter, signal)) {
      if (observation.type !== EventType.CommandInvoked) continue;
      const artifact = observation.data['artifact'];
      if (typeof artifact !== 'object' || artifact === null) continue;
      const name = (artifact as Record<string, unknown>)['name'];
      if (typeof name !== 'string') continue;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * Every observation the adapter has on disk. Collects with the returned
 * cursor until a pass finds nothing new and moves the cursor no further.
 */
async function readAll(adapter: HarnessAdapter, signal: AbortSignal): Promise<Observation[]> {
  const all: Observation[] = [];
  let since: Cursor | undefined;
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const { observations, cursor } = await adapter.collect({ since, signal });
    all.push(...observations);
    if (observations.length === 0 && JSON.stringify(cursor) === JSON.stringify(since)) break;
    since = cursor;
  }
  return all;
}

/**
 * Joins the inventory with invocation counts. A plugin skill matches its full
 * `<plugin>:<name>` ID. A skill with no known plugin (user and synced skills)
 * also matches invocations that prefix a plugin to its name, because synced
 * skills are invoked as `<plugin>:<name>` but no plugin is recorded on disk.
 */
export function buildReport(
  skills: readonly InstalledSkill[],
  invocations: ReadonlyMap<string, number>,
): SkillReport {
  // An invocation of an installed plugin skill belongs to that skill only, so
  // a user skill with the same bare name does not count it too.
  const pluginIds = new Set(skills.filter((s) => s.plugin !== null).map((s) => s.id));
  const byName = new Map<string, number>();
  for (const [id, n] of invocations) {
    if (pluginIds.has(id)) continue;
    const colon = id.indexOf(':');
    if (colon > 0) {
      const name = id.slice(colon + 1);
      byName.set(name, (byName.get(name) ?? 0) + n);
    }
  }

  const report: SkillReport = {
    installed: skills.length,
    byHarness: {},
    used: [],
    neverUsed: [],
    notMeasured: {},
  };
  for (const skill of skills) {
    report.byHarness[skill.harness] = (report.byHarness[skill.harness] ?? 0) + 1;
    if (!USAGE_MEASURED.has(skill.harness)) {
      report.notMeasured[skill.harness] = (report.notMeasured[skill.harness] ?? 0) + 1;
      continue;
    }
    const exact = invocations.get(skill.id) ?? 0;
    const prefixed = skill.plugin === null ? (byName.get(skill.name) ?? 0) : 0;
    const uses = exact + prefixed;
    (uses > 0 ? report.used : report.neverUsed).push({ skill, uses });
  }
  report.used.sort((a, b) => (b.uses ?? 0) - (a.uses ?? 0) || a.skill.id.localeCompare(b.skill.id));
  report.neverUsed.sort((a, b) => a.skill.id.localeCompare(b.skill.id));
  return report;
}

const HARNESS_LABEL: Record<Harness, string> = {
  [Harness.ClaudeCode]: 'Claude Code',
  [Harness.Cursor]: 'Cursor',
  [Harness.CursorAgent]: 'Cursor Agent',
  [Harness.Kiro]: 'Kiro',
};

/** Plain text for the terminal. Skill names and scopes only, no paths. */
export function formatReport(report: SkillReport): string {
  const lines: string[] = [];
  const counts = Object.entries(report.byHarness)
    .map(([harness, n]) => `${HARNESS_LABEL[harness as Harness]} ${String(n)}`)
    .join(', ');
  lines.push(`Installed skills: ${String(report.installed)}${counts === '' ? '' : ` (${counts})`}`);
  if (report.installed === 0) {
    lines.push('No skills, rules or steering files found.');
    return lines.join('\n');
  }

  lines.push('', 'Most used (from session files on this machine):');
  if (report.used.length === 0) lines.push('  none seen yet');
  for (const { skill, uses } of report.used) {
    lines.push(`  ${String(uses ?? 0).padStart(4)}  ${skill.id}`);
  }

  lines.push('', 'Never used:');
  if (report.neverUsed.length === 0) lines.push('  none');
  for (const { skill } of report.neverUsed) {
    lines.push(`  ${skill.id}  (${skill.scope})`);
  }

  const unmeasured = Object.entries(report.notMeasured);
  if (unmeasured.length > 0) {
    lines.push('', 'Usage not measured yet:');
    for (const [harness, n] of unmeasured) {
      lines.push(`  ${HARNESS_LABEL[harness as Harness]}: ${String(n)} installed`);
    }
  }
  return lines.join('\n');
}
