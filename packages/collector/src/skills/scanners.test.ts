import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { Harness } from '@fwcoach/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { InstalledSkill } from './inventory.js';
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

// A synthetic home folder and two repos. Folder names and descriptions contain
// CANARY: paths and descriptions must never reach the public projection.
let base: string;
let home: string;
let repoA: string;
let repoB: string;
const SHARED = '---\nname: shared\ndescription: CANARY shared skill\n---\nDo the shared thing.\n';

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'fwcoach-skills-'));
  home = join(base, 'home-CANARY');
  repoA = join(base, 'CANARY-repo-a');
  repoB = join(base, 'CANARY-repo-b');
  put(
    join(home, '.claude/skills/review/SKILL.md'),
    '---\nname: review\ndescription: "CANARY review"\n---\nBody\n',
  );
  put(join(home, '.claude/skills/synced/sync-one/SKILL.md'), '---\nname: sync-one\n---\nBody\n');
  put(join(home, '.claude/skills/no-skill-file/notes.md'), 'not a skill\n');
  put(
    join(home, '.claude/plugins/cache/mkt/acme-plugin/1.2.0/skills/lint/SKILL.md'),
    '---\nname: lint\n---\nLint\n',
  );
  put(join(repoA, '.claude/skills/shared/SKILL.md'), SHARED);
  put(join(repoB, '.claude/skills/shared/SKILL.md'), SHARED);
  put(join(repoA, '.cursor/rules/style.mdc'), '---\ndescription: CANARY style\n---\nUse tabs.\n');
  put(join(repoA, '.cursor/rules/backend/api.mdc'), 'Keep handlers small.\n');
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
  it('finds user, synced, workspace and plugin skills', async () => {
    const skills = await new ClaudeSkillScanner({ home }).scan([repoA, repoB]);
    expect(ids(skills)).toEqual(['acme-plugin:lint', 'review', 'shared', 'shared', 'sync-one']);
    const lint = skills.find((s) => s.id === 'acme-plugin:lint');
    expect(lint).toMatchObject({
      scope: 'plugin',
      plugin: 'acme-plugin',
      harness: Harness.ClaudeCode,
    });
    const review = skills.find((s) => s.id === 'review');
    expect(review).toMatchObject({ scope: 'user', plugin: null, description: 'CANARY review' });
  });

  it('hashes the definition file with SHA-256', async () => {
    const skills = await new ClaudeSkillScanner({ home }).scan([repoA]);
    const shared = skills.find((s) => s.id === 'shared');
    expect(shared?.contentHash).toBe(createHash('sha256').update(SHARED).digest('hex'));
    expect(shared?.scope).toBe('workspace');
  });
});

describe('CursorRuleScanner', () => {
  it('finds project rules, nested rules and the legacy .cursorrules file', async () => {
    const skills = await new CursorRuleScanner().scan([repoA, repoB]);
    expect(ids(skills)).toEqual(['api', 'cursorrules', 'style']);
    expect(skills.every((s) => s.harness === Harness.Cursor && s.scope === 'workspace')).toBe(true);
  });
});

describe('KiroSteeringScanner', () => {
  it('finds global and workspace steering files', async () => {
    const skills = await new KiroSteeringScanner({ home }).scan([repoA, repoB]);
    expect(skills.map((s) => [s.id, s.scope]).sort()).toEqual([
      ['style', 'user'],
      ['team', 'workspace'],
    ]);
  });
});

describe('inventory', () => {
  it('counts a skill copied into two repos once', async () => {
    const all = await scanAll(defaultScanners({ home }), [repoA, repoB]);
    expect(all.filter((s) => s.id === 'shared')).toHaveLength(1);
    expect(all).toHaveLength(9);
  });

  it('keeps the same ID when the copies differ in content', () => {
    const skill = (hash: string, path: string): InstalledSkill => ({
      id: 'x',
      name: 'x',
      description: null,
      harness: Harness.Kiro,
      scope: 'workspace',
      plugin: null,
      contentHash: hash,
      localPath: path,
      modifiedAt: '2026-11-20T10:00:00.000Z',
    });
    expect(dedupeSkills([skill('a', '/1'), skill('b', '/2'), skill('a', '/3')])).toHaveLength(2);
  });

  it('carries no paths or descriptions in what leaves the machine', async () => {
    const all = await scanAll(defaultScanners({ home }), [repoA, repoB]);
    const outgoing = JSON.stringify(all.map(toPublic));
    expect(outgoing).not.toContain('CANARY');
    expect(JSON.stringify(all)).toContain('CANARY');
  });

  it('returns nothing, not an error, when nothing is installed', async () => {
    await expect(scanAll(defaultScanners({ home: join(base, 'empty') }), [])).resolves.toEqual([]);
  });
});

describe('frontMatter', () => {
  it('reads simple keys and strips quotes', () => {
    expect(frontMatter('---\nname: a\ndescription: "b c"\n---\nbody')).toEqual({
      name: 'a',
      description: 'b c',
    });
  });

  it('ignores files without a front matter block', () => {
    expect(frontMatter('name: a\n')).toEqual({});
  });
});
