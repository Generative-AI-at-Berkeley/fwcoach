import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { Harness } from '@fwcoach/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SkillScope, type InstalledSkill } from './inventory.js';
import {
  ClaudeSkillScanner,
  CursorRuleScanner,
  KiroSteeringScanner,
  dedupeSkills,
  defaultScanners,
  frontMatter,
  scanAll,
  toPublic,
} from './scanners.js';

// A synthetic home folder and two repos, laid out as docs/formats/claude-code.md
// and docs/formats/kiro.md describe. Folder names and descriptions contain
// CANARY: paths and descriptions must never reach the public projection or a log.
let base: string;
let home: string;
let repoA: string;
let repoB: string;
const SHARED = '---\nname: shared\ndescription: CANARY shared skill\n---\nDo the shared thing.\n';
const warnings: unknown[] = [];
const logger = { warn: (obj: unknown) => warnings.push(obj) };

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function skillMd(name: string, extra = ''): string {
  return `---\nname: ${name}\n${extra}---\nBody\n`;
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'fwcoach-skills-'));
  home = join(base, 'home-CANARY');
  repoA = join(base, 'CANARY-repo-a');
  repoB = join(base, 'CANARY-repo-b');
  const outside = join(base, 'CANARY-outside');
  const claude = join(home, '.claude');

  put(join(claude, 'skills/review/SKILL.md'), skillMd('review', 'description: "CANARY review"\n'));
  put(join(claude, 'skills/no-skill-file/notes.md'), 'not a skill\n');
  // Synced skills sit two levels down: synced/<bucket>/<name>/SKILL.md.
  put(join(claude, 'skills/synced/0000aaaa_1111bbbb/sync-one/SKILL.md'), skillMd('sync-one'));
  put(join(claude, 'skills/synced/0000aaaa_1111bbbb/manifest.json'), '{"skills":[]}\n');
  // A path as the name falls back to the folder name.
  put(join(claude, 'skills/bad-name/SKILL.md'), skillMd('/home/someone/CANARY-secret'));
  // An unclosed block: the body must not be read as keys.
  put(join(claude, 'skills/unclosed/SKILL.md'), '---\nname: CANARY-from-body\nno closing line\n');
  // A block scalar description is skipped, not taken literally.
  put(
    join(claude, 'skills/folded/SKILL.md'),
    '---\nname: folded\ndescription: >\n  long text\n---\nBody\n',
  );
  // Over the size limit.
  put(join(claude, 'skills/huge/SKILL.md'), `---\nname: huge\n---\n${'x'.repeat(1024 * 1024 + 1)}`);

  // A symlinked skill folder inside the root is followed; one pointing outside is not.
  put(join(claude, 'skills/inner/real/SKILL.md'), skillMd('inner-real'));
  symlinkSync(join(claude, 'skills/inner/real'), join(claude, 'skills/linked-inside'));
  put(join(outside, 'escaped/SKILL.md'), skillMd('escaped'));
  symlinkSync(join(outside, 'escaped'), join(claude, 'skills/escaped'));

  // Plugins: only enabled ones in plugins/cache count. The marketplace clone never does.
  put(
    join(claude, 'settings.json'),
    JSON.stringify({ enabledPlugins: { 'acme-plugin@mkt': true, 'off-plugin@mkt': false } }),
  );
  put(join(claude, 'plugins/cache/mkt/acme-plugin/1.2.0/skills/lint/SKILL.md'), skillMd('lint'));
  put(join(claude, 'plugins/cache/mkt/off-plugin/1.0.0/skills/off/SKILL.md'), skillMd('off'));
  put(
    join(claude, 'plugins/marketplaces/mkt/plugins/catalogue-only/skills/cat/SKILL.md'),
    skillMd('cat'),
  );

  put(join(repoA, '.claude/skills/shared/SKILL.md'), SHARED);
  put(join(repoB, '.claude/skills/shared/SKILL.md'), SHARED);
  put(join(repoA, '.cursor/rules/style.mdc'), '---\ndescription: CANARY style\n---\nUse tabs.\n');
  put(join(repoA, '.cursor/rules/backend/api.mdc'), 'Keep handlers small.\n');
  put(join(repoA, '.cursor/rules/has spaces CANARY.mdc'), 'Name does not fit the pattern.\n');
  put(join(repoA, '.cursorrules'), 'Legacy rules.\n');
  put(join(home, '.kiro/steering/style.md'), '---\ninclusion: always\n---\nShort functions.\n');
  put(join(repoB, '.kiro/steering/team.md'), 'Team rules.\n');
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

function ids(skills: InstalledSkill[]): string[] {
  return skills.map((s) => s.id).sort();
}

describe('ClaudeSkillScanner', () => {
  it('finds user, synced, workspace and enabled plugin skills', async () => {
    const skills = await new ClaudeSkillScanner({ home }).scan([repoA, repoB]);
    expect(ids(skills)).toEqual([
      'acme-plugin:lint',
      'bad-name',
      'folded',
      'inner-real',
      'review',
      'shared',
      'shared',
      'sync-one',
      'unclosed',
    ]);
  });

  it('reads synced skills two levels down, with the bare name as ID', async () => {
    const skills = await new ClaudeSkillScanner({ home }).scan([]);
    expect(skills.find((s) => s.name === 'sync-one')).toMatchObject({
      id: 'sync-one',
      scope: SkillScope.User,
      plugin: null,
    });
  });

  it('fails the scan when settings.json is unreadable, rather than dropping plugin skills', async () => {
    const other = mkdtempSync(join(tmpdir(), 'fwcoach-settings-'));
    try {
      put(join(other, '.claude/settings.json'), '{"enabledPlugins": {"acme');
      await expect(new ClaudeSkillScanner({ home: other }).scan([])).rejects.toThrow(
        'settings.json unreadable (SyntaxError)',
      );
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('treats a missing settings.json as no enabled plugins', async () => {
    const other = mkdtempSync(join(tmpdir(), 'fwcoach-settings-'));
    try {
      put(join(other, '.claude/skills/solo/SKILL.md'), '---\nname: solo\n---\nBody\n');
      const skills = await new ClaudeSkillScanner({ home: other }).scan([]);
      expect(ids(skills)).toEqual(['solo']);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('records the cached version folder as the plugin skill version', async () => {
    const skills = await new ClaudeSkillScanner({ home }).scan([]);
    expect(skills.find((s) => s.id === 'acme-plugin:lint')).toMatchObject({ version: '1.2.0' });
  });

  it('lists only enabled plugins from the cache, never the marketplace catalogue', async () => {
    const skills = await new ClaudeSkillScanner({ home }).scan([]);
    const plugins = skills.filter((s) => s.scope === SkillScope.Plugin);
    expect(plugins.map((s) => s.id)).toEqual(['acme-plugin:lint']);
    expect(plugins[0]?.plugin).toBe('acme-plugin');
  });

  it('follows symlinks that stay inside the folder and skips ones that leave it', async () => {
    const skills = await new ClaudeSkillScanner({ home }).scan([]);
    expect(skills.filter((s) => s.name === 'inner-real')).toHaveLength(1);
    expect(skills.some((s) => s.name === 'escaped')).toBe(false);
  });

  it('never sends a name that is not a slug, and never parses an unclosed block', async () => {
    const skills = await new ClaudeSkillScanner({ home }).scan([]);
    expect(skills.find((s) => s.localPath.includes('bad-name'))?.name).toBe('bad-name');
    expect(skills.find((s) => s.localPath.includes('unclosed'))?.name).toBe('unclosed');
    expect(skills.find((s) => s.name === 'folded')?.description).toBeNull();
    expect(skills.some((s) => s.name === 'huge')).toBe(false);
  });

  it('hashes the definition file with SHA-256', async () => {
    const skills = await new ClaudeSkillScanner({ home }).scan([repoA]);
    const shared = skills.find((s) => s.id === 'shared');
    expect(shared?.contentHash).toBe(createHash('sha256').update(SHARED).digest('hex'));
    expect(shared?.scope).toBe(SkillScope.Workspace);
  });
});

describe('CursorRuleScanner', () => {
  it('finds project rules, nested rules and the legacy .cursorrules file', async () => {
    const skills = await new CursorRuleScanner().scan([repoA, repoB]);
    expect(ids(skills)).toEqual(['api', 'cursorrules', 'style']);
    for (const skill of skills) {
      expect(skill).toMatchObject({ harness: Harness.Cursor, scope: SkillScope.Workspace });
    }
  });
});

describe('KiroSteeringScanner', () => {
  it('finds global and workspace steering files', async () => {
    const skills = await new KiroSteeringScanner({ home }).scan([repoA, repoB]);
    expect(skills.map((s) => [s.id, s.scope]).sort()).toEqual([
      ['style', SkillScope.User],
      ['team', SkillScope.Workspace],
    ]);
  });
});

describe('inventory', () => {
  it('counts a skill copied into two repos once', async () => {
    const all = await scanAll(defaultScanners({ home }), [repoA, repoB]);
    expect(all.filter((s) => s.id === 'shared')).toHaveLength(1);
    // 8 distinct Claude skills, 3 Cursor rules, 2 Kiro steering files.
    expect(all).toHaveLength(13);
  });

  it('keeps entries with the same ID but different content apart', () => {
    const skill = (hash: string, path: string): InstalledSkill => ({
      id: 'x',
      name: 'x',
      description: null,
      harness: Harness.Kiro,
      scope: SkillScope.Workspace,
      plugin: null,
      contentHash: hash,
      localPath: path,
      modifiedAt: '2026-11-20T10:00:00.000Z',
    });
    expect(dedupeSkills([skill('a', '/1'), skill('b', '/2'), skill('a', '/3')])).toHaveLength(2);
  });

  it('carries no paths or descriptions in what leaves the machine, nor in warnings', async () => {
    warnings.length = 0;
    const all = await scanAll(defaultScanners({ home, logger }), [repoA, repoB], logger);
    expect(JSON.stringify(all.map(toPublic))).not.toContain('CANARY');
    expect(JSON.stringify(all)).toContain('CANARY');
    expect(warnings.length).toBeGreaterThan(0);
    expect(JSON.stringify(warnings)).not.toContain('CANARY');
  });

  it('returns nothing, not an error, when nothing is installed', async () => {
    await expect(scanAll(defaultScanners({ home: join(base, 'empty') }), [])).resolves.toEqual([]);
  });

  it('warns and fails, without the file content, when settings.json is not JSON', async () => {
    const badHome = join(base, 'bad-settings');
    mkdirSync(join(badHome, '.claude'), { recursive: true });
    writeFileSync(join(badHome, '.claude', 'settings.json'), '{ CANARY');
    warnings.length = 0;
    const scan = new ClaudeSkillScanner({ home: badHome, logger }).scan([]);
    await expect(scan).rejects.not.toThrow('CANARY');
    expect(warnings).toEqual([
      { harness: Harness.ClaudeCode, reason: 'unreadable settings (SyntaxError)' },
    ]);
  });

  it('keeps going when one scanner throws', async () => {
    const broken = { harness: Harness.Cursor, scan: () => Promise.reject(new Error('CANARY')) };
    const all = await scanAll([broken, new KiroSteeringScanner({ home })], [repoB], logger);
    expect(ids(all)).toEqual(['style', 'team']);
  });
});

// Root ignores file modes, so the permission cases only mean something as a normal user.
const asRoot = process.getuid?.() === 0;

describe('unreadable and unusual entries', () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'fwcoach-skills-edge-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** A fresh synthetic home with one readable Claude skill and one Kiro steering file. */
  function freshHome(name: string): string {
    const h = join(dir, name);
    put(join(h, '.claude/skills/ok/SKILL.md'), skillMd('ok'));
    put(join(h, '.claude/skills/locked/SKILL.md'), skillMd('locked'));
    put(join(h, '.kiro/steering/style.md'), 'Short functions.\n');
    return h;
  }

  it.skipIf(asRoot)('fails the scan when a skill file cannot be read, not drop it', async () => {
    const h = freshHome('file-000');
    const file = join(h, '.claude/skills/locked/SKILL.md');
    chmodSync(file, 0o000);
    try {
      await expect(new ClaudeSkillScanner({ home: h }).scan([])).rejects.toThrow('EACCES');
    } finally {
      chmodSync(file, 0o644);
    }
  });

  it.skipIf(asRoot)('fails the scan when a skills folder cannot be listed', async () => {
    const h = freshHome('dir-000');
    const skills = join(h, '.claude/skills');
    const steering = join(h, '.kiro/steering');
    chmodSync(skills, 0o000);
    chmodSync(steering, 0o000);
    try {
      await expect(new ClaudeSkillScanner({ home: h }).scan([])).rejects.toThrow('EACCES');
      await expect(new KiroSteeringScanner({ home: h }).scan([])).rejects.toThrow('EACCES');
    } finally {
      chmodSync(skills, 0o755);
      chmodSync(steering, 0o755);
    }
  });

  it('skips symlink loops and links to the folder itself without failing', async () => {
    const h = freshHome('loops');
    const skills = join(h, '.claude/skills');
    symlinkSync(join(skills, 'loop-b'), join(skills, 'loop-a'));
    symlinkSync(join(skills, 'loop-a'), join(skills, 'loop-b'));
    symlinkSync(skills, join(skills, 'self'));
    symlinkSync(join(skills, 'missing'), join(skills, 'dangling'));
    const found = await new ClaudeSkillScanner({ home: h }).scan([]);
    expect(ids(found)).toEqual(['locked', 'ok']);
  });

  it('keeps a folder whose name starts with two dots, which is still inside', async () => {
    const h = freshHome('dots');
    put(join(h, '.claude/skills/..dots/SKILL.md'), skillMd('dots'));
    const found = await new ClaudeSkillScanner({ home: h }).scan([]);
    expect(ids(found)).toEqual(['dots', 'locked', 'ok']);
  });

  it('looks only at .cursorrules in a workspace root, not at the rest of it', async () => {
    const repo = join(dir, 'busy-repo');
    put(join(repo, '.cursorrules'), 'Legacy rules.\n');
    put(join(repo, 'src/index.ts'), 'export {};\n');
    symlinkSync(join(dir, 'elsewhere'), join(repo, 'linked-out'));
    const seen: unknown[] = [];
    const found = await new CursorRuleScanner({
      logger: { warn: (o: unknown) => seen.push(o) },
    }).scan([repo]);
    expect(ids(found)).toEqual(['cursorrules']);
    expect(seen).toEqual([]);
  });

  it('reads front matter after a byte order mark and with CRLF line ends', () => {
    expect(frontMatter('\uFEFF---\r\nname: a\r\ndescription: b\r\n---\r\nbody').meta).toEqual({
      name: 'a',
      description: 'b',
    });
  });

  it('falls back to the folder name when the front matter name is not a plain string', async () => {
    const h = join(dir, 'odd-names');
    put(join(h, '.claude/skills/listed/SKILL.md'), '---\nname: [a, b]\n---\n');
    put(join(h, '.claude/skills/commented/SKILL.md'), '---\nname: x # note\n---\n');
    put(join(h, '.claude/skills/empty/SKILL.md'), '');
    const found = await new ClaudeSkillScanner({ home: h }).scan([]);
    expect(found.map((s) => s.name).sort()).toEqual(['commented', 'empty', 'listed']);
  });

  it('keeps the same skill name in different harnesses as separate entries', async () => {
    const h = join(dir, 'cross');
    const repo = join(dir, 'cross-repo');
    put(join(h, '.claude/skills/review/SKILL.md'), skillMd('review'));
    put(join(h, '.kiro/steering/review.md'), skillMd('review'));
    put(join(repo, '.cursor/rules/review.md'), skillMd('review'));
    const found = await scanAll(defaultScanners({ home: h }), [repo]);
    expect(found.map((s) => `${s.harness}/${s.id}`).sort()).toEqual([
      'claude-code/review',
      'cursor/review',
      'kiro/review',
    ]);
  });
});

describe('frontMatter', () => {
  it('reads simple keys and strips quotes', () => {
    expect(frontMatter('---\nname: a\ndescription: "b c"\n---\nbody')).toEqual({
      meta: { name: 'a', description: 'b c' },
      malformed: false,
    });
  });

  it('ignores files without a front matter block', () => {
    expect(frontMatter('name: a\n')).toEqual({ meta: {}, malformed: false });
  });

  it('reports an unclosed block and reads nothing from it', () => {
    expect(frontMatter('---\nname: a\nbody\n')).toEqual({ meta: {}, malformed: true });
  });

  it('skips block scalars', () => {
    expect(frontMatter('---\nname: a\ndescription: |-\n  text\n---\n').meta).toEqual({ name: 'a' });
  });
});
