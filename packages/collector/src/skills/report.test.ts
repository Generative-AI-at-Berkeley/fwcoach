import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { EventType, Harness } from '@fwcoach/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { HarnessAdapter, Observation } from '../adapters/types.js';
import { skillsCommand } from './command.js';
import { SkillScope, type InstalledSkill } from './inventory.js';
import { buildReport, countInvocations, formatReport } from './report.js';

const signal = new AbortController().signal;
const FIXTURES = join(import.meta.dirname, '..', '..', 'fixtures');

function skill(id: string, extra: Partial<InstalledSkill> = {}): InstalledSkill {
  return {
    id,
    name: id.includes(':') ? id.slice(id.indexOf(':') + 1) : id,
    description: null,
    harness: Harness.ClaudeCode,
    scope: SkillScope.User,
    plugin: id.includes(':') ? id.slice(0, id.indexOf(':')) : null,
    contentHash: 'a'.repeat(64),
    localPath: `/home/dev/CANARY/${id}`,
    modifiedAt: '2026-11-20T10:00:00.000Z',
    ...extra,
  };
}

describe('buildReport', () => {
  it('sorts used skills by uses and lists the rest as never used', () => {
    const report = buildReport(
      [skill('acme:lint'), skill('acme:review'), skill('notes')],
      new Map([
        ['acme:review', 3],
        ['acme:lint', 1],
      ]),
    );
    expect(report.used.map((u) => [u.skill.id, u.uses])).toEqual([
      ['acme:review', 3],
      ['acme:lint', 1],
    ]);
    expect(report.neverUsed.map((u) => u.skill.id)).toEqual(['notes']);
  });

  it('matches a skill with no plugin to invocations that prefix one (synced skills)', () => {
    const report = buildReport([skill('sync-one')], new Map([['anthropic-skills:sync-one', 2]]));
    expect(report.used.map((u) => [u.skill.id, u.uses])).toEqual([['sync-one', 2]]);
  });

  it('does not let a plugin skill borrow another plugin with the same skill name', () => {
    const report = buildReport([skill('acme:lint')], new Map([['other:lint', 5]]));
    expect(report.neverUsed.map((u) => u.skill.id)).toEqual(['acme:lint']);
  });

  it('gives a plugin skill invocation to that plugin skill, not a user skill with its name', () => {
    const report = buildReport([skill('lint'), skill('acme:lint')], new Map([['acme:lint', 2]]));
    expect(report.used.map((u) => [u.skill.id, u.uses])).toEqual([['acme:lint', 2]]);
    expect(report.neverUsed.map((u) => u.skill.id)).toEqual(['lint']);
  });

  it('reports Cursor and Kiro as not measured instead of never used', () => {
    const report = buildReport(
      [
        skill('style', { harness: Harness.Cursor, scope: SkillScope.Workspace }),
        skill('team', { harness: Harness.Kiro }),
      ],
      new Map(),
    );
    expect(report.neverUsed).toEqual([]);
    expect(report.notMeasured).toEqual({ [Harness.Cursor]: 1, [Harness.Kiro]: 1 });
  });
});

describe('countInvocations', () => {
  const invoked: Observation = {
    type: EventType.CommandInvoked,
    occurredAt: '2026-11-20T10:00:00.000Z',
    sourceKey: ['a'],
    msg: 'skill invoked',
    session: { sessionId: 's' },
    data: { artifact: { name: 'acme:review', type: 'skills' } },
  };

  /** An adapter that holds its one file back for `waits` passes, as Claude Code does for a meta.json. */
  function adapter(harness: HarnessAdapter['harness'], waits = 0): HarnessAdapter {
    return {
      harness,
      detect: () => Promise.resolve({ installed: true, formats: [], warnings: [] }),
      collect: ({ since }) => {
        const pass = Number(since?.['pass'] ?? 0);
        if (pass > waits) return Promise.resolve({ cursor: { pass }, observations: [] });
        return Promise.resolve({
          cursor: { pass: pass + 1 },
          observations: pass === waits ? [invoked] : [],
        });
      },
    };
  }

  it('counts command_invoked events by artifact name from measured harnesses only', async () => {
    const counts = await countInvocations(
      [adapter(Harness.ClaudeCode), adapter(Harness.Kiro)],
      signal,
    );
    expect([...counts]).toEqual([['acme:review', 1]]);
  });

  it('keeps reading while the adapter holds a file back for a pass', async () => {
    const counts = await countInvocations([adapter(Harness.ClaudeCode, 3)], signal);
    expect([...counts]).toEqual([['acme:review', 1]]);
  });
});

describe('fwcoach skills', () => {
  let home: string;

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'fwcoach-skills-cmd-'));
    const claude = join(home, '.claude');
    // AG-2's skill fixture: one session that invokes example-plugin:review.
    cpSync(join(FIXTURES, 'claude-code', 'skill', 'claude'), claude, { recursive: true });
    const put = (path: string, text: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    };
    put(
      join(claude, 'settings.json'),
      JSON.stringify({ enabledPlugins: { 'example-plugin@mkt': true } }),
    );
    const plugin = join(claude, 'plugins/cache/mkt/example-plugin/1.0.0/skills');
    put(join(plugin, 'review/SKILL.md'), '---\nname: review\n---\nReview.\n');
    put(join(plugin, 'lint/SKILL.md'), '---\nname: lint\n---\nLint.\n');
    put(join(claude, 'skills/notes/SKILL.md'), '---\nname: notes\n---\nNotes.\n');
    put(join(home, '.kiro/steering/style.md'), 'Short functions.\n');
  });

  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('lists the used and never-used skills with networking disabled', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network disabled'));
    // Below fetch too: http, https, net and tls all open sockets through Socket.connect.
    const connectSpy = vi.spyOn(Socket.prototype, 'connect').mockImplementation(() => {
      throw new Error('network disabled');
    });
    try {
      const out = await skillsCommand({ home, workspaceRoots: [], signal });
      expect(out).toContain('Installed skills: 4 (Claude Code 3, Kiro 1)');
      expect(out).toMatch(/Most used[^\n]*\n\s+1 {2}example-plugin:review/);
      expect(out).toContain('example-plugin:lint  (plugin)');
      expect(out).toContain('notes  (user)');
      expect(out).toContain('Kiro: 1 installed');
      expect(out).not.toContain('CANARY');
      expect(out).not.toContain(home);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(connectSpy).not.toHaveBeenCalled();
    } finally {
      connectSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it('says so when nothing is installed', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'fwcoach-skills-empty-'));
    try {
      const out = await skillsCommand({ home: empty, workspaceRoots: [], signal });
      expect(out).toContain('Installed skills: 0');
      expect(out).toContain('No skills, rules or steering files found.');
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe('formatReport', () => {
  it('prints names and scopes, never paths', () => {
    const out = formatReport(buildReport([skill('notes')], new Map()));
    expect(out).toContain('notes  (user)');
    expect(out).not.toContain('/home/dev');
  });
});
