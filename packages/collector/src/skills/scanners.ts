import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';

import { Harness } from '@fwcoach/contracts';

import type { InstalledSkill, SkillScanner } from './inventory.js';

/**
 * Skill scanners for each harness (spec 6.4, P0). Fully offline: they only
 * read local files. What counts as a skill:
 *
 * - Claude Code: `SKILL.md` folders in `<claude>/skills/`, `<repo>/.claude/skills/`,
 *   and each installed plugin's `skills/` folder (docs/formats/claude-code.md).
 * - Cursor: project rules in `<repo>/.cursor/rules/` (`.mdc`, `.md`) and the
 *   legacy `<repo>/.cursorrules` file. User rules live in Cursor's settings
 *   database, not in files, so they are not listed here (AG-3 to confirm).
 * - Kiro: steering files in `~/.kiro/steering/` and `<repo>/.kiro/steering/`
 *   (docs/formats/kiro.md). Powers are not read yet: no installed Power has
 *   been observed, so the layout is unknown.
 *
 * `localPath` and `description` stay on this machine. Use `toPublic` before
 * anything leaves it.
 */

export interface ScannerOptions {
  /** The user's home folder. Defaults to the real one; tests point it at a fake. */
  home?: string;
}

// Plugin trees are a few levels deep (marketplace, plugin, version). Bounded so
// a symlink loop or a huge cache cannot stall a scan.
const MAX_PLUGIN_DEPTH = 5;
const VERSION_LIKE = /^v?\d+(\.\d+)*([-+].*)?$/;

export class ClaudeSkillScanner implements SkillScanner {
  readonly harness = Harness.ClaudeCode;
  private readonly claude: string;

  constructor(options: ScannerOptions = {}) {
    this.claude = join(options.home ?? homedir(), '.claude');
  }

  async scan(workspaceRoots: readonly string[]): Promise<InstalledSkill[]> {
    const found: InstalledSkill[] = [];
    await this.skillFolders(join(this.claude, 'skills'), 'user', null, found);
    // Synced skills sit one level down, in skills/synced/<name>/SKILL.md.
    await this.skillFolders(join(this.claude, 'skills', 'synced'), 'user', null, found);
    for (const root of workspaceRoots) {
      await this.skillFolders(join(root, '.claude', 'skills'), 'workspace', null, found);
    }
    for (const dir of await findDirsNamed(
      join(this.claude, 'plugins'),
      'skills',
      MAX_PLUGIN_DEPTH,
    )) {
      await this.skillFolders(dir, 'plugin', pluginNameOf(dir), found);
    }
    return found;
  }

  private async skillFolders(
    dir: string,
    scope: InstalledSkill['scope'],
    plugin: string | null,
    out: InstalledSkill[],
  ): Promise<void> {
    for (const entry of await listDir(dir)) {
      if (!entry.isDirectory()) continue;
      const file = join(dir, entry.name, 'SKILL.md');
      const read = await readSkillFile(file);
      if (read === null) continue;
      const name = read.meta['name'] ?? entry.name;
      out.push({
        id: plugin === null ? name : `${plugin}:${name}`,
        name,
        description: read.meta['description'] ?? null,
        harness: this.harness,
        scope,
        plugin,
        contentHash: read.hash,
        localPath: file,
        modifiedAt: read.modifiedAt,
      });
    }
  }
}

export class CursorRuleScanner implements SkillScanner {
  readonly harness = Harness.Cursor;

  async scan(workspaceRoots: readonly string[]): Promise<InstalledSkill[]> {
    const found: InstalledSkill[] = [];
    for (const root of workspaceRoots) {
      for (const file of await filesWithExt(join(root, '.cursor', 'rules'), ['.mdc', '.md'])) {
        await pushFileSkill(file, this.harness, 'workspace', found);
      }
      await pushFileSkill(join(root, '.cursorrules'), this.harness, 'workspace', found);
    }
    return found;
  }
}

export class KiroSteeringScanner implements SkillScanner {
  readonly harness = Harness.Kiro;
  private readonly kiro: string;

  constructor(options: ScannerOptions = {}) {
    this.kiro = join(options.home ?? homedir(), '.kiro');
  }

  async scan(workspaceRoots: readonly string[]): Promise<InstalledSkill[]> {
    const found: InstalledSkill[] = [];
    for (const file of await filesWithExt(join(this.kiro, 'steering'), ['.md'])) {
      await pushFileSkill(file, this.harness, 'user', found);
    }
    for (const root of workspaceRoots) {
      for (const file of await filesWithExt(join(root, '.kiro', 'steering'), ['.md'])) {
        await pushFileSkill(file, this.harness, 'workspace', found);
      }
    }
    return found;
  }
}

export function defaultScanners(options: ScannerOptions = {}): SkillScanner[] {
  return [
    new ClaudeSkillScanner(options),
    new CursorRuleScanner(),
    new KiroSteeringScanner(options),
  ];
}

/** Every scanner's results, de-duplicated. One unreadable harness never stops the others. */
export async function scanAll(
  scanners: readonly SkillScanner[],
  workspaceRoots: readonly string[],
): Promise<InstalledSkill[]> {
  const all: InstalledSkill[] = [];
  for (const scanner of scanners) {
    const found = await scanner.scan(workspaceRoots).catch(() => []);
    for (const skill of found) all.push(skill);
  }
  return dedupeSkills(all);
}

/**
 * The same skill file copied into several repos counts once: one entry per
 * harness and content hash. Kept: the entry whose ID sorts first, so the
 * result does not depend on folder order.
 */
export function dedupeSkills(skills: readonly InstalledSkill[]): InstalledSkill[] {
  const byKey = new Map<string, InstalledSkill>();
  const sorted = [...skills].sort(
    (a, b) => a.id.localeCompare(b.id) || a.localPath.localeCompare(b.localPath),
  );
  for (const skill of sorted) {
    const key = `${skill.harness}\u001f${skill.contentHash}`;
    if (!byKey.has(key)) byKey.set(key, skill);
  }
  return [...byKey.values()];
}

/** What may leave the machine: IDs, names, hashes and dates. No paths, no descriptions. */
export type PublicSkill = Omit<InstalledSkill, 'localPath' | 'description'>;

export function toPublic(skill: InstalledSkill): PublicSkill {
  return {
    id: skill.id,
    name: skill.name,
    harness: skill.harness,
    scope: skill.scope,
    plugin: skill.plugin,
    contentHash: skill.contentHash,
    modifiedAt: skill.modifiedAt,
  };
}

async function pushFileSkill(
  file: string,
  harness: Harness,
  scope: InstalledSkill['scope'],
  out: InstalledSkill[],
): Promise<void> {
  const read = await readSkillFile(file);
  if (read === null) return;
  const name = basename(file, extname(file)).replace(/^\./, '');
  out.push({
    id: name,
    name,
    description: read.meta['description'] ?? null,
    harness,
    scope,
    plugin: null,
    contentHash: read.hash,
    localPath: file,
    modifiedAt: read.modifiedAt,
  });
}

interface SkillFile {
  hash: string;
  modifiedAt: string;
  meta: Partial<Record<string, string>>;
}

async function readSkillFile(file: string): Promise<SkillFile | null> {
  try {
    const [bytes, info] = await Promise.all([readFile(file), stat(file)]);
    if (!info.isFile()) return null;
    return {
      hash: createHash('sha256').update(bytes).digest('hex'),
      modifiedAt: info.mtime.toISOString(),
      meta: frontMatter(bytes.toString('utf8')),
    };
  } catch {
    return null;
  }
}

/**
 * `key: value` pairs from a leading `---` block. Enough for `name` and
 * `description`; anything fancier in the YAML is ignored rather than parsed.
 */
export function frontMatter(text: string): Partial<Record<string, string>> {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return {};
  const meta: Partial<Record<string, string>> = {};
  for (const line of lines.slice(1)) {
    if (line.trim() === '---') break;
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (match === null) continue;
    const [, key, raw] = match;
    if (key === undefined || raw === undefined) continue;
    const value = raw.trim().replace(/^(['"])(.*)\1$/, '$2');
    if (value !== '') meta[key] = value;
  }
  return meta;
}

/**
 * The plugin a `skills/` folder belongs to: its parent folder, or the one
 * above when the parent is a version number (`<plugin>/1.2.0/skills`).
 */
function pluginNameOf(skillsDir: string): string {
  const parent = dirname(skillsDir);
  const name = basename(parent);
  return VERSION_LIKE.test(name) ? basename(dirname(parent)) : name;
}

async function findDirsNamed(root: string, name: string, depth: number): Promise<string[]> {
  if (depth < 0) return [];
  const found: string[] = [];
  for (const entry of await listDir(root)) {
    if (!entry.isDirectory()) continue;
    const path = join(root, entry.name);
    if (entry.name === name) found.push(path);
    else for (const dir of await findDirsNamed(path, name, depth - 1)) found.push(dir);
  }
  return found.sort();
}

async function filesWithExt(dir: string, exts: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await listDir(dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      // Cursor allows nested rule folders. One level is enough in practice.
      for (const nested of await listDir(path)) {
        if (nested.isFile() && exts.includes(extname(nested.name)))
          found.push(join(path, nested.name));
      }
    } else if (entry.isFile() && exts.includes(extname(entry.name))) {
      found.push(path);
    }
  }
  return found.sort();
}

async function listDir(path: string) {
  return readdir(path, { withFileTypes: true }).catch(() => []);
}
