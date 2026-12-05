import { EventType, Harness } from '@fwcoach/contracts';
import { describe, expect, it } from 'vitest';

import { normalize } from '../normalize/normalizer.js';
import { applyPolicy, ContentLevel } from '../policy/content-level.js';
import type { InstalledSkill, SkillScanner } from './inventory.js';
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

function adapter(list: () => InstalledSkill[], clock: { now: Date }) {
  return new InventoryAdapter({
    scanner: scannerOf(list),
    deviceId: 'dev_SYNTHETIC0001',
    now: () => clock.now,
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
      inventory: { ide: 'claude-code', n_plugins: 1, rules: { user: 1, workspace: 0, plugin: 1 } },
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
    expect(applyPolicy(event, ContentLevel.L1).action).toBe('send');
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
          deviceId,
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

  it('sends nothing when no skills are installed', async () => {
    const clock = { now: new Date('2026-12-04T08:00:00.000Z') };
    const inventory = adapter(() => [], clock);
    await expect(inventory.detect()).resolves.toMatchObject({ installed: false });
    expect((await inventory.collect({ since: undefined, signal })).observations).toEqual([]);
  });
});
