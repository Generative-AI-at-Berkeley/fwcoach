import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EventType, Harness, MAX_INVENTORY_SKILLS } from '@fwcoach/contracts';
import { describe, expect, it } from 'vitest';

import { normalize } from '../normalize/normalizer.js';
import { applyPolicy, ContentLevel } from '../policy/content-level.js';
import type { InstalledSkill, SkillScanner } from './inventory.js';
import { ClaudeSkillScanner } from './scanners.js';
import { InventoryAdapter } from './snapshot.js';

const signal = new AbortController().signal;
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function skill(id: string, hash: string, extra: Partial<InstalledSkill> = {}): InstalledSkill {
  return {
    id,
    name: id,
    description: 'CANARY description',
    harness: Harness.ClaudeCode,
    scope: 'user',
    plugin: null,
    contentHash: hash,
    localPath: `/home/dev/CANARY/.claude/skills/${id}/SKILL.md`,
    modifiedAt: '2026-11-20T10:00:00.000Z',
    ...extra,
  };
}

function scannerOf(list: () => InstalledSkill[]): SkillScanner {
  return { harness: Harness.ClaudeCode, scan: () => Promise.resolve(list()) };
}

function adapter(list: () => InstalledSkill[], clock: { now: Date }, roots?: string[]) {
  return new InventoryAdapter({
    scanner: scannerOf(list),
    device: { id: () => Promise.resolve('dev_SYNTHETIC0001') },
    now: () => clock.now,
    ...(roots && { workspaceRoots: roots }),
  });
}

const ctx = {
  harness: Harness.ClaudeCode,
  harnessVersion: null,
  agentVersion: '0.1.0',
  deviceId: 'dev_SYNTHETIC0001',
  os: 'darwin',
  osVersion: '25.0.0',
};

describe('InventoryAdapter', () => {
  it('emits counts in data and the skills in ext.fwcoach.skills, with no paths or descriptions', async () => {
    const skills = [
      skill('review', HASH_A),
      skill('acme-plugin:lint', HASH_B, { scope: 'plugin', plugin: 'acme-plugin', name: 'lint' }),
    ];
    const clock = { now: new Date('2026-12-04T20:00:00.000Z') };
    const { observations } = await adapter(() => skills, clock).collect({
      since: undefined,
      signal,
    });
    expect(observations).toHaveLength(1);

    const event = normalize(observations[0]!, ctx);
    expect(event.event_type).toBe(EventType.InventorySnapshot);
    expect(event.data).toEqual({
      inventory: { ide: 'claude-code', n_plugins: 1, rules: { user: 1, plugin: 1 } },
    });
    expect(event.ext.fwcoach?.skills).toEqual([
      {
        id: 'acme-plugin:lint',
        name: 'lint',
        scope: 'plugin',
        plugin: 'acme-plugin',
        content_hash: HASH_B,
        modified_at: '2026-11-20T10:00:00.000Z',
      },
      {
        id: 'review',
        name: 'review',
        scope: 'user',
        plugin: null,
        content_hash: HASH_A,
        modified_at: '2026-11-20T10:00:00.000Z',
      },
    ]);
    expect(JSON.stringify(event)).not.toContain('CANARY');
    // What leaves the device (#201): no catalog loaded, so both names are custom.
    const result = applyPolicy(event, ContentLevel.L1);
    if (result.action !== 'send') throw new Error(`expected send, got drop: ${result.reason}`);
    expect(result.event.ext.fwcoach?.skills?.map((s) => [s.id, s.name, s.scope])).toEqual([
      ['custom', 'custom', 'plugin'],
      ['custom', 'custom', 'user'],
    ]);
  });

  it('marks user and plugin complete, so the backend can tell removed from not scanned', async () => {
    const clock = { now: new Date('2026-12-04T08:00:00.000Z') };
    // Workspace is never complete: a skill in a repo that was not scanned is still installed.
    const { observations } = await adapter(() => [skill('review', HASH_A)], clock, [
      '/repo',
    ]).collect({ since: undefined, signal });
    const event = normalize(observations[0]!, ctx);
    expect(event.ext.fwcoach?.complete_skill_scopes).toEqual(['user', 'plugin']);
    const l1 = applyPolicy(event, ContentLevel.L1);
    if (l1.action !== 'send') throw new Error(`expected send, got drop: ${l1.reason}`);
    expect(l1.event.ext.fwcoach?.complete_skill_scopes).toEqual(['user', 'plugin']);
    // L0 sends no skill list, so a complete scope would mean nothing there.
    const l0 = applyPolicy(event, ContentLevel.L0);
    if (l0.action !== 'send') throw new Error(`expected send, got drop: ${l0.reason}`);
    expect(l0.event.ext.fwcoach?.complete_skill_scopes).toBeUndefined();
  });

  it('sends once a day when nothing changes', async () => {
    const clock = { now: new Date('2026-12-04T08:00:00.000Z') };
    const inventory = adapter(() => [skill('review', HASH_A)], clock);
    expect((await inventory.collect({ since: undefined, signal })).observations).toHaveLength(1);

    clock.now = new Date('2026-12-04T20:00:00.000Z');
    expect((await inventory.collect({ since: undefined, signal })).observations).toHaveLength(0);

    clock.now = new Date('2026-12-05T08:00:00.000Z');
    expect((await inventory.collect({ since: undefined, signal })).observations).toHaveLength(1);
  });

  it('sends again as soon as the installed skills change', async () => {
    let installed = [skill('review', HASH_A)];
    const clock = { now: new Date('2026-12-04T08:00:00.000Z') };
    const inventory = adapter(() => installed, clock);
    await inventory.collect({ since: undefined, signal });

    installed = [skill('review', HASH_B)];
    const { observations } = await inventory.collect({ since: undefined, signal });
    expect(observations).toHaveLength(1);
  });

  it('resumes from a saved cursor without re-sending', async () => {
    const clock = { now: new Date('2026-12-04T08:00:00.000Z') };
    const first = await adapter(() => [skill('review', HASH_A)], clock).collect({
      since: undefined,
      signal,
    });
    const restarted = adapter(() => [skill('review', HASH_A)], clock);
    const again = await restarted.collect({ since: first.cursor, signal });
    expect(again.observations).toEqual([]);
  });

  it('gives two machines with the same skills different event IDs', async () => {
    const clock = { now: new Date('2026-12-04T08:00:00.000Z') };
    const scanner = scannerOf(() => [skill('review', HASH_A)]);
    const ids = await Promise.all(
      ['dev_SYNTHETIC0001', 'dev_SYNTHETIC0002'].map(async (deviceId) => {
        const result = await new InventoryAdapter({
          scanner,
          device: { id: () => Promise.resolve(deviceId) },
          now: () => clock.now,
        }).collect({
          since: undefined,
          signal,
        });
        return normalize(result.observations[0]!, { ...ctx, deviceId }).event_id;
      }),
    );
    expect(ids[0]).not.toBe(ids[1]);
  });

  it('sends nothing when no skills were ever installed, and detect() never scans', async () => {
    let scans = 0;
    const clock = { now: new Date('2026-12-04T08:00:00.000Z') };
    const inventory = adapter(() => {
      scans += 1;
      return [];
    }, clock);
    await expect(inventory.detect()).resolves.toMatchObject({ installed: true });
    expect(scans).toBe(0);
    expect((await inventory.collect({ since: undefined, signal })).observations).toEqual([]);
    expect(scans).toBe(1);
  });

  it('gives A, B, A, B on one day four different event IDs', async () => {
    let installed = [skill('review', HASH_A)];
    const clock = { now: new Date('2026-12-04T08:00:00.000Z') };
    const inventory = adapter(() => installed, clock);
    const ids: string[] = [];
    for (const hash of [HASH_A, HASH_B, HASH_A, HASH_B]) {
      installed = [skill('review', hash)];
      const { observations } = await inventory.collect({ since: undefined, signal });
      expect(observations).toHaveLength(1);
      ids.push(normalize(observations[0]!, ctx).event_id);
    }
    expect(new Set(ids).size).toBe(4);
  });

  it('reports the last skill being removed once, then stays quiet', async () => {
    let installed = [skill('review', HASH_A)];
    const clock = { now: new Date('2026-12-04T08:00:00.000Z') };
    const inventory = adapter(() => installed, clock);
    await inventory.collect({ since: undefined, signal });

    installed = [];
    const { observations } = await inventory.collect({ since: undefined, signal });
    expect(observations).toHaveLength(1);
    const event = normalize(observations[0]!, ctx);
    expect(event.ext.fwcoach?.skills).toEqual([]);

    clock.now = new Date('2026-12-05T08:00:00.000Z');
    expect((await inventory.collect({ since: undefined, signal })).observations).toEqual([]);
  });

  it('counts workspace skills only when repos were scanned', async () => {
    const clock = { now: new Date('2026-12-04T08:00:00.000Z') };
    const withRoots = adapter(() => [skill('review', HASH_A)], clock, ['/repo']);
    const { observations } = await withRoots.collect({ since: undefined, signal });
    expect(observations[0]?.data).toEqual({
      inventory: { ide: 'claude-code', n_plugins: 0, rules: { user: 1, plugin: 0, workspace: 0 } },
    });
  });

  it('saves its cursor under its own key, apart from the session adapter', () => {
    const clock = { now: new Date('2026-12-04T08:00:00.000Z') };
    expect(adapter(() => [], clock).cursorKey).toBe('claude-code:inventory');
  });

  it('caps the skills one snapshot carries', async () => {
    const many = Array.from({ length: MAX_INVENTORY_SKILLS + 5 }, (_, i) =>
      skill(`s${String(i).padStart(4, '0')}`, i.toString(16).padStart(64, '0')),
    );
    const clock = { now: new Date('2026-12-04T08:00:00.000Z') };
    const { observations } = await adapter(() => many, clock).collect({ since: undefined, signal });
    const event = normalize(observations[0]!, ctx);
    expect(event.ext.fwcoach?.skills).toHaveLength(MAX_INVENTORY_SKILLS);
    // A cut list is complete for no scope, or the cut skills would read as removed.
    expect(event.ext.fwcoach?.complete_skill_scopes).toEqual([]);
  });

  // Root ignores file modes, so this only means something as a normal user.
  it.skipIf(process.getuid?.() === 0)(
    'does not report skills as removed when their folder becomes unreadable',
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'fwcoach-inventory-'));
      const skills = join(home, '.claude', 'skills');
      mkdirSync(join(skills, 'review'), { recursive: true });
      writeFileSync(join(skills, 'review', 'SKILL.md'), '---\nname: review\n---\nBody\n');
      const clock = { now: new Date('2026-12-04T08:00:00.000Z') };
      const inventory = new InventoryAdapter({
        scanner: new ClaudeSkillScanner({ home }),
        device: { id: () => Promise.resolve('dev_SYNTHETIC0001') },
        now: () => clock.now,
      });
      try {
        const first = await inventory.collect({ since: undefined, signal });
        expect(first.observations).toHaveLength(1);
        chmodSync(skills, 0o000);
        clock.now = new Date('2026-12-04T09:00:00.000Z');
        await expect(inventory.collect({ since: first.cursor, signal })).resolves.toEqual({
          observations: [],
          cursor: first.cursor,
        });
      } finally {
        chmodSync(skills, 0o755);
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it('sends nothing and keeps its cursor when the scan fails', async () => {
    const clock = { now: new Date('2026-12-04T08:00:00.000Z') };
    const inventory = new InventoryAdapter({
      scanner: { harness: Harness.ClaudeCode, scan: () => Promise.reject(new Error('boom')) },
      device: { id: () => Promise.resolve('dev_SYNTHETIC0001') },
      now: () => clock.now,
    });
    const since = { day: '2026-12-04', hash: HASH_A, seq: 0 };
    await expect(inventory.collect({ since, signal })).resolves.toEqual({
      observations: [],
      cursor: since,
    });
  });
});
