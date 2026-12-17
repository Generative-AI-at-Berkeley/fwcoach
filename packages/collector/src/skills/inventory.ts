import type { Harness, SkillScope } from '@fwcoach/contracts';

/** Where a skill is installed. One definition, in contracts, because it goes on the wire. */
export { SkillScope } from '@fwcoach/contracts';

/**
 * One skill installed on this machine (spec 6.4, P0). The same shape feeds
 * skill_dim on the backend, which de-duplicates across engineers by
 * contentHash plus id.
 */
export interface InstalledSkill {
  /** Stable across machines: plugin name plus skill name, for example "acme-plugin:review". */
  id: string;
  name: string;
  description: string | null;
  harness: Harness;
  scope: SkillScope;
  /** Plugin or marketplace it came from, when known. */
  plugin: string | null;
  /** Plugin version from the install folder, when known. Local only: it drives catalog lookups. */
  version?: string;
  /** SHA-256 of the skill's definition file. Lets the backend spot edited copies. */
  contentHash: string;
  /** Local only. Never uploaded: paths are content under the policy. */
  localPath: string;
  modifiedAt: string;
}

/**
 * Finds installed skills for one harness. What counts as a skill differs by
 * harness: Claude skills and plugin skills, Cursor rules, Kiro steering files.
 * Implementations live in scanners.ts. Fully offline.
 */
export interface SkillScanner {
  readonly harness: Harness;
  scan(workspaceRoots: readonly string[]): Promise<InstalledSkill[]>;
}
