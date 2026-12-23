import { createHash } from 'node:crypto';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, relative, sep } from 'node:path';

import { Harness } from '@fwcoach/contracts';

import type { Logger } from '../logger.js';
import { SkillScope, type InstalledSkill, type SkillScanner } from './inventory.js';

/**
 * Skill scanners for each harness (spec 6.4, P0). Fully offline: they only
 * read local files. What counts as a skill:
 *
 * - Claude Code (docs/formats/claude-code.md): `<claude>/skills/<name>/`,
 *   synced skills in `<claude>/skills/synced/<bucket>/<name>/`,
 *   `<repo>/.claude/skills/<name>/`, and skills of enabled plugins under
 *   `<claude>/plugins/cache/`. `plugins/marketplaces/` is a catalogue clone,
 *   so it is never read: present there does not mean installed.
 * - Cursor: project rules in `<repo>/.cursor/rules/` (`.mdc`, `.md`) and the
 *   legacy `<repo>/.cursorrules`. User rules live in Cursor's settings
 *   database, not in files (AG-3 to confirm).
 * - Kiro (docs/formats/kiro.md): steering files in `~/.kiro/steering/` and
 *   `<repo>/.kiro/steering/`. Powers are not read: no installed Power has been
 *   observed yet.
 *
 * Names must match the pattern AG-2 uses for invocations, or the folder name
 * is used instead, so a path or free text in front matter never goes out.
 * Symlinks are followed only when the target stays inside the folder being
 * scanned. A folder or file that is there but unreadable (EACCES) fails the
 * scan, so a snapshot never reports its skills as removed. `localPath` and
 * `description` stay on this machine: use `toPublic` before anything leaves it.
 */

export interface ScannerOptions {
  /** The user's home folder. Defaults to the real one; tests point it at a fake. */
  home?: string;
  /** Warned with the harness and a reason only, never a path or file content. */
  logger?: Pick<Logger, 'warn'>;
}

/** The skill name pattern AG-2 sends for invocations (docs/formats/claude-code.md). */
const SAFE_SKILL_NAME = /^[\w.-]{1,128}$/;
/** Definition files above this are skipped: no real skill file is this big. */
const MAX_SKILL_BYTES = 1024 * 1024;
const VERSION_LIKE = /^v?\d+(\.\d+)*([-+].*)?$/;

interface Entry {
  name: string;
  path: string;
  real: string;
  isDir: boolean;
  isFile: boolean;
  size: number;
  mtime: Date;
}

interface SkillFile {
  hash: string;
  modifiedAt: string;
  meta: Partial<Record<string, string>>;
}

/** Shared state for one scan: logging, and the real paths already read. */
class Walk {
  private readonly seen = new Set<string>();

  constructor(
    readonly harness: Harness,
    private readonly logger: Pick<Logger, 'warn'> | undefined,
  ) {}

  warn(reason: string): void {
    this.logger?.warn({ harness: this.harness, reason }, 'skill scan skipped an entry');
  }

  /**
   * Warns, then fails the scan. A folder or file that is there but cannot be
   * read says nothing about what is installed, so the inventory must not
   * report its skills as removed.
   */
  fail(reason: string): never {
    this.warn(reason);
    throw new Error(`Skill scan incomplete: ${reason}.`);
  }

  /** Entries of `dir` with symlinks resolved, kept only if they stay inside `root`. */
  async entries(dir: string, root: string): Promise<Entry[]> {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT') return [];
      // A file where a folder is expected holds no skills. Anything else is unreadable.
      if (code === 'ENOTDIR') {
        this.warn(`not a folder (${code})`);
        return [];
      }
      return this.fail(`unreadable folder (${code})`);
    }
    const rootReal = await realpath(root).catch(() => null);
    if (rootReal === null) return [];
    const out: Entry[] = [];
    for (const name of names.sort()) {
      const entry = await this.resolve(dir, name, rootReal, true);
      if (entry !== null) out.push(entry);
    }
    return out;
  }

  /**
   * One named entry of `dir`, or null if it is not there. Looked up on its
   * own, so the rest of the folder (a whole repo, a skill's assets) is never
   * listed or warned about.
   */
  async entry(dir: string, name: string, root: string): Promise<Entry | null> {
    const rootReal = await realpath(root).catch(() => null);
    if (rootReal === null) return null;
    return this.resolve(dir, name, rootReal, false);
  }

  private async resolve(
    dir: string,
    name: string,
    rootReal: string,
    listed: boolean,
  ): Promise<Entry | null> {
    const path = join(dir, name);
    try {
      const real = await realpath(path);
      if (!isInside(rootReal, real)) {
        this.warn('symlink points outside the scanned folder');
        return null;
      }
      const info = await stat(real);
      return {
        name,
        path,
        real,
        isDir: info.isDirectory(),
        isFile: info.isFile(),
        size: info.size,
        mtime: info.mtime,
      };
    } catch (error) {
      const code = errorCode(error);
      // Not there, a dangling link or a link loop: nothing installed here.
      if (code === 'ENOENT' || code === 'ELOOP') {
        if (listed) this.warn(`unreadable entry (${code})`);
        return null;
      }
      return this.fail(`unreadable entry (${code})`);
    }
  }

  /** Reads one definition file once. Null if it is not a regular file, too big, or already read. */
  async read(entry: Entry): Promise<SkillFile | null> {
    if (!entry.isFile) return null;
    if (entry.size > MAX_SKILL_BYTES) {
      this.warn('definition file over the size limit');
      return null;
    }
    if (this.seen.has(entry.real)) return null;
    this.seen.add(entry.real);
    try {
      // Re-checked on the open handle, so a file swapped for a fifo after the
      // stat above cannot block the scan.
      const handle = await open(entry.real, 'r');
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > MAX_SKILL_BYTES) return null;
        const bytes = await handle.readFile();
        const parsed = frontMatter(bytes.toString('utf8'));
        if (parsed.malformed) this.warn('front matter without a closing ---');
        return {
          hash: createHash('sha256').update(bytes).digest('hex'),
          modifiedAt: info.mtime.toISOString(),
          meta: parsed.meta,
        };
      } finally {
        await handle.close();
      }
    } catch (error) {
      const code = errorCode(error);
      // Removed since it was listed: it is no longer installed.
      if (code === 'ENOENT') return null;
      return this.fail(`unreadable file (${code})`);
    }
  }

  /** The front matter name if it fits the pattern, else the fallback if that does, else null. */
  safeName(preferred: string | undefined, fallback: string): string | null {
    if (preferred !== undefined && SAFE_SKILL_NAME.test(preferred)) return preferred;
    if (preferred !== undefined) this.warn('name in front matter does not fit the pattern');
    if (SAFE_SKILL_NAME.test(fallback)) return fallback;
    this.warn('file or folder name does not fit the pattern');
    return null;
  }
}

export class ClaudeSkillScanner implements SkillScanner {
  readonly harness = Harness.ClaudeCode;
  private readonly claude: string;

  constructor(private readonly options: ScannerOptions = {}) {
    this.claude = join(options.home ?? homedir(), '.claude');
  }

  async scan(workspaceRoots: readonly string[]): Promise<InstalledSkill[]> {
    const walk = new Walk(this.harness, this.options.logger);
    const found: InstalledSkill[] = [];
    const skills = join(this.claude, 'skills');
    await this.skillFolders(walk, skills, skills, SkillScope.User, null, found);
    // Synced skills: synced/<bucket>/<name>/SKILL.md. The bucket is an opaque
    // ID and manifest.json names no plugin, so the ID is the bare skill name.
    // Invocations carry `<plugin>:<name>`; BE-3 joins on the part after ':'.
    const synced = join(skills, 'synced');
    for (const bucket of await walk.entries(synced, synced)) {
      if (bucket.isDir) {
        await this.skillFolders(walk, bucket.path, synced, SkillScope.User, null, found);
      }
    }
    for (const root of workspaceRoots) {
      const dir = join(root, '.claude', 'skills');
      await this.skillFolders(walk, dir, dir, SkillScope.Workspace, null, found);
    }
    await this.pluginSkills(walk, found);
    return found;
  }

  /**
   * Skills of enabled plugins only. `enabledPlugins` in settings.json lists
   * `<plugin>@<marketplace>: true`, and the installed copies live in
   * `plugins/cache/<marketplace>/<plugin>/[<version>/]skills/`.
   */
  private async pluginSkills(walk: Walk, out: InstalledSkill[]): Promise<void> {
    const enabled = await enabledPlugins(walk, join(this.claude, 'settings.json'));
    if (enabled.size === 0) return;
    const cache = join(this.claude, 'plugins', 'cache');
    for (const marketplace of await walk.entries(cache, cache)) {
      if (!marketplace.isDir) continue;
      for (const plugin of await walk.entries(marketplace.path, cache)) {
        if (!plugin.isDir || !enabled.has(`${plugin.name}@${marketplace.name}`)) continue;
        if (!SAFE_SKILL_NAME.test(plugin.name)) {
          walk.warn('plugin name does not fit the pattern');
          continue;
        }
        const versions = (await walk.entries(plugin.path, cache)).filter(
          (e) => e.isDir && VERSION_LIKE.test(e.name),
        );
        // Several cached versions: the most recently written one is in use.
        const current = versions.sort((a, b) => b.mtime.getTime() - a.mtime.getTime())[0];
        const dir = join(current?.path ?? plugin.path, 'skills');
        const before = out.length;
        await this.skillFolders(walk, dir, cache, SkillScope.Plugin, plugin.name, out);
        if (current !== undefined) {
          for (const skill of out.slice(before)) skill.version = current.name;
        }
      }
    }
  }

  private async skillFolders(
    walk: Walk,
    dir: string,
    root: string,
    scope: SkillScope,
    plugin: string | null,
    out: InstalledSkill[],
  ): Promise<void> {
    for (const folder of await walk.entries(dir, root)) {
      if (!folder.isDir || folder.name === 'synced') continue;
      const file = await walk.entry(folder.path, 'SKILL.md', root);
      if (file === null) continue;
      const read = await walk.read(file);
      if (read === null) continue;
      const name = walk.safeName(read.meta['name'], folder.name);
      if (name === null) continue;
      out.push({
        id: plugin === null ? name : `${plugin}:${name}`,
        name,
        description: read.meta['description'] ?? null,
        harness: this.harness,
        scope,
        plugin,
        contentHash: read.hash,
        localPath: file.path,
        modifiedAt: read.modifiedAt,
      });
    }
  }
}

export class CursorRuleScanner implements SkillScanner {
  readonly harness = Harness.Cursor;

  constructor(private readonly options: ScannerOptions = {}) {}

  async scan(workspaceRoots: readonly string[]): Promise<InstalledSkill[]> {
    const walk = new Walk(this.harness, this.options.logger);
    const found: InstalledSkill[] = [];
    for (const root of workspaceRoots) {
      for (const file of await filesWithExt(walk, join(root, '.cursor', 'rules'), [
        '.mdc',
        '.md',
      ])) {
        await pushFileSkill(walk, file, SkillScope.Workspace, found);
      }
      const legacy = await walk.entry(root, '.cursorrules', root);
      if (legacy !== null) await pushFileSkill(walk, legacy, SkillScope.Workspace, found);
    }
    return found;
  }
}

export class KiroSteeringScanner implements SkillScanner {
  readonly harness = Harness.Kiro;
  private readonly kiro: string;

  constructor(private readonly options: ScannerOptions = {}) {
    this.kiro = join(options.home ?? homedir(), '.kiro');
  }

  async scan(workspaceRoots: readonly string[]): Promise<InstalledSkill[]> {
    const walk = new Walk(this.harness, this.options.logger);
    const found: InstalledSkill[] = [];
    for (const file of await filesWithExt(walk, join(this.kiro, 'steering'), ['.md'])) {
      await pushFileSkill(walk, file, SkillScope.User, found);
    }
    for (const root of workspaceRoots) {
      for (const file of await filesWithExt(walk, join(root, '.kiro', 'steering'), ['.md'])) {
        await pushFileSkill(walk, file, SkillScope.Workspace, found);
      }
    }
    return found;
  }
}

export function defaultScanners(options: ScannerOptions = {}): SkillScanner[] {
  return [
    new ClaudeSkillScanner(options),
    new CursorRuleScanner(options),
    new KiroSteeringScanner(options),
  ];
}

/** Every scanner's results, de-duplicated. One failing harness never stops the others. */
export async function scanAll(
  scanners: readonly SkillScanner[],
  workspaceRoots: readonly string[],
  logger?: Pick<Logger, 'warn'>,
): Promise<InstalledSkill[]> {
  const all: InstalledSkill[] = [];
  for (const scanner of scanners) {
    try {
      for (const skill of await scanner.scan(workspaceRoots)) all.push(skill);
    } catch (error) {
      logger?.warn({ harness: scanner.harness, reason: errorCode(error) }, 'skill scan failed');
    }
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
  walk: Walk,
  file: Entry,
  scope: SkillScope,
  out: InstalledSkill[],
): Promise<void> {
  const read = await walk.read(file);
  if (read === null) return;
  // File names come from repos, so they are checked like front matter names.
  const name = walk.safeName(undefined, basename(file.name, extname(file.name)).replace(/^\./, ''));
  if (name === null) return;
  out.push({
    id: name,
    name,
    description: read.meta['description'] ?? null,
    harness: walk.harness,
    scope,
    plugin: null,
    contentHash: read.hash,
    localPath: file.path,
    modifiedAt: read.modifiedAt,
  });
}

/** Files with one of `exts` in `dir` and one nested level (Cursor allows rule subfolders). */
async function filesWithExt(walk: Walk, dir: string, exts: readonly string[]): Promise<Entry[]> {
  const found: Entry[] = [];
  for (const entry of await walk.entries(dir, dir)) {
    if (entry.isDir) {
      for (const nested of await walk.entries(entry.path, dir)) {
        if (nested.isFile && exts.includes(extname(nested.name))) found.push(nested);
      }
    } else if (entry.isFile && exts.includes(extname(entry.name))) {
      found.push(entry);
    }
  }
  return found;
}

export interface FrontMatter {
  meta: Partial<Record<string, string>>;
  /** A leading `---` with no closing one. */
  malformed: boolean;
}

/**
 * `key: value` pairs from a leading `---` block closed by another `---`. An
 * unclosed block yields nothing, so a file body is never read as keys. Block
 * scalars (`key: >`, `key: |`) are skipped rather than taken literally.
 */
export function frontMatter(text: string): FrontMatter {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return { meta: {}, malformed: false };
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
  if (end === -1) return { meta: {}, malformed: true };
  const meta: Partial<Record<string, string>> = {};
  for (const line of lines.slice(1, end)) {
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (match === null) continue;
    const [, key, raw] = match;
    if (key === undefined || raw === undefined) continue;
    const value = raw.trim();
    if (value === '' || /^[>|][+-]?\d*$/.test(value)) continue;
    meta[key] = value.replace(/^(['"])(.*)\1$/, '$2');
  }
  return { meta, malformed: false };
}

async function enabledPlugins(walk: Walk, settingsFile: string): Promise<Set<string>> {
  let failed: string;
  try {
    // One handle for the check and the read, so the file cannot change in between.
    const handle = await open(settingsFile, 'r');
    let text: string;
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_SKILL_BYTES) return new Set();
      text = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null) return new Set();
    const enabled = (parsed as Record<string, unknown>)['enabledPlugins'];
    if (typeof enabled !== 'object' || enabled === null) return new Set();
    return new Set(
      Object.entries(enabled as Record<string, unknown>)
        .filter(([, on]) => on === true)
        .map(([key]) => key),
    );
  } catch (error) {
    // No settings file means no plugins are enabled. Anything else (bad JSON,
    // no permission) is warned and fails the scan, so the inventory sends
    // nothing rather than a snapshot that silently drops every plugin skill.
    if (errorCode(error) === 'ENOENT') return new Set();
    failed = errorCode(error);
  }
  // Thrown outside the catch and without a cause, so the JSON error never travels with it.
  walk.warn(`unreadable settings (${failed})`);
  throw new Error(`Claude settings.json unreadable (${failed}).`);
}

/** True if `real` is `rootReal` or under it. A name that only starts with `..` is still inside. */
function isInside(rootReal: string, real: string): boolean {
  const rel = relative(rootReal, real);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** The error's code (ENOENT, EACCES) or class name. Never its message, which can hold a path. */
export function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const value: unknown = error.code;
    if (typeof value === 'string') return value;
  }
  return error instanceof Error ? error.name : 'unknown';
}
