import { join } from 'node:path';

import { Harness } from '@fwcoach/contracts';
import { describe, expect, it, vi } from 'vitest';

import {
  CatalogHostError,
  DirectorySource,
  HttpSource,
  MarketplaceCatalog,
  assertAllowedHost,
  compareVersions,
  updatesAvailable,
} from './catalog.js';
import { SkillScope, type InstalledSkill } from './inventory.js';

// The synthetic marketplace: review-kit 1.3.0 (review, lint), notes-kit 0.4.1 (notes).
const MARKETPLACE = join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'testkit',
  'fixtures',
  'marketplace',
);
const local = () => new MarketplaceCatalog('mock', new DirectorySource(MARKETPLACE));

function installed(id: string, version?: string): InstalledSkill {
  const [plugin, name] = id.split(':') as [string, string];
  return {
    id,
    name,
    description: null,
    harness: Harness.ClaudeCode,
    scope: SkillScope.Plugin,
    plugin,
    ...(version !== undefined && { version }),
    contentHash: 'a'.repeat(64),
    localPath: `/home/dev/.claude/plugins/cache/mkt/${plugin}/${version ?? ''}/skills/${name}/SKILL.md`,
    modifiedAt: '2026-11-20T10:00:00.000Z',
  };
}

describe('MarketplaceCatalog', () => {
  it('looks up skills by <plugin>:<skill> in the mock marketplace', async () => {
    const entries = await local().lookup(['review-kit:review', 'notes-kit:notes']);
    expect(entries).toEqual([
      {
        id: 'review-kit:review',
        name: 'review',
        plugin: 'review-kit',
        version: '1.3.0',
        description: 'Review a change before merge.',
        publishedAt: '2026-11-28T09:00:00Z',
      },
      {
        id: 'notes-kit:notes',
        name: 'notes',
        plugin: 'notes-kit',
        version: '0.4.1',
        description: 'Keep running notes.',
        publishedAt: '2026-10-02T09:00:00Z',
      },
    ]);
  });

  it('skips skills and plugins the marketplace does not have, and unsafe names', async () => {
    const entries = await local().lookup([
      'review-kit:missing',
      'nope-kit:review',
      'review-kit:../../etc',
      'no-colon',
    ]);
    expect(entries).toEqual([]);
  });

  it('needs no network for a local marketplace', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network disabled'));
    try {
      await expect(local().lookup(['review-kit:lint'])).resolves.toHaveLength(1);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('allowedHosts', () => {
  it('refuses a host that is not in allowedHosts, before any request', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const source = new HttpSource(
      'https://catalog.example.invalid/mkt',
      ['other.example.invalid'],
      fetchImpl,
    );
    const catalog = new MarketplaceCatalog('remote', source);
    await expect(catalog.lookup(['review-kit:review'])).rejects.toBeInstanceOf(CatalogHostError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('declares the hosts its source enforces', () => {
    const source = new HttpSource('https://catalog.example.invalid/mkt', [
      'catalog.example.invalid',
    ]);
    expect(new MarketplaceCatalog('remote', source).allowedHosts).toEqual([
      'catalog.example.invalid',
    ]);
    expect(local().allowedHosts).toEqual([]);
  });

  it('drops a file over the byte cap without reading it whole', async () => {
    const host = 'catalog.example.invalid';
    let pulled = 0;
    // An endless body with no Content-Length, in 64 KiB chunks of a 3-byte character.
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new TextEncoder().encode('\u20ac'.repeat((64 * 1024) / 3)));
      },
    });
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(new Response(endless)));
    const source = new HttpSource(`https://${host}/mkt`, [host], fetchImpl);
    await expect(source.readText('x.json')).resolves.toBeNull();
    expect(pulled).toBeLessThan(40);
  });

  it('drops a file whose Content-Length is over the cap', async () => {
    const host = 'catalog.example.invalid';
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response('{}', { headers: { 'content-length': String(2 * 1024 * 1024) } }),
      ),
    );
    const source = new HttpSource(`https://${host}/mkt`, [host], fetchImpl);
    await expect(source.readText('x.json')).resolves.toBeNull();
  });

  it('fails the lookup on a malformed marketplace.json instead of reporting it empty', async () => {
    const source = { allowedHosts: [], readText: () => Promise.resolve('{"plugins": [') };
    await expect(new MarketplaceCatalog('broken', source).lookup(['a:b'])).rejects.toThrow(
      'marketplace.json is not valid JSON',
    );
  });

  it('refuses plain http even for an allowed host', () => {
    expect(() => {
      assertAllowedHost(new URL('http://catalog.example.invalid/x'), ['catalog.example.invalid']);
    }).toThrow(CatalogHostError);
  });

  it('fetches from an allowed host and reads the same layout', async () => {
    const files: Record<string, string> = {
      '/mkt/.claude-plugin/marketplace.json': JSON.stringify({
        plugins: [{ name: 'review-kit', source: './plugins/review-kit', version: '1.3.0' }],
      }),
      '/mkt/plugins/review-kit/.claude-plugin/plugin.json': JSON.stringify({ version: '1.3.0' }),
      '/mkt/plugins/review-kit/skills/review/SKILL.md': '---\nname: review\n---\nReview.\n',
    };
    const fetchImpl = vi.fn<typeof fetch>((input) => {
      const path = new URL(
        input instanceof Request ? input.url : input instanceof URL ? input.href : input,
      ).pathname;
      const body = files[path];
      return Promise.resolve(new Response(body ?? '', { status: body === undefined ? 404 : 200 }));
    });
    const host = 'catalog.example.invalid';
    const source = new HttpSource(`https://${host}/mkt`, [host], fetchImpl);
    const entries = await new MarketplaceCatalog('remote', source).lookup(['review-kit:review']);
    expect(entries.map((e) => [e.id, e.version])).toEqual([['review-kit:review', '1.3.0']]);
    for (const [input] of fetchImpl.mock.calls) {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
      expect(new URL(url).hostname).toBe(host);
    }
  });
});

describe('updatesAvailable', () => {
  it('reports installed plugin skills with a newer catalog version', async () => {
    const updates = await updatesAvailable(
      [installed('review-kit:review', '1.2.0'), installed('notes-kit:notes', '0.4.1')],
      local(),
    );
    expect(updates.map((u) => [u.skill.id, u.installedVersion, u.catalog.version])).toEqual([
      ['review-kit:review', '1.2.0', '1.3.0'],
    ]);
  });

  it('makes no lookup without a local signal', async () => {
    const lookup = vi.fn().mockResolvedValue([]);
    const catalog = { name: 'spy', allowedHosts: [], lookup };
    // A user skill and a plugin skill with no known version: nothing to compare.
    const user: InstalledSkill = {
      ...installed('review-kit:review'),
      plugin: null,
      scope: SkillScope.User,
    };
    await expect(updatesAvailable([user, installed('notes-kit:notes')], catalog)).resolves.toEqual(
      [],
    );
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe('compareVersions', () => {
  it('compares numerically and ignores pre-release suffixes', () => {
    expect(compareVersions('1.10.0', '1.9.2')).toBeGreaterThan(0);
    expect(compareVersions('v2.0', '2.0.0')).toBe(0);
    expect(compareVersions('1.2.0-beta', '1.2.0')).toBe(0);
    expect(compareVersions('0.4.0', '0.4.1')).toBeLessThan(0);
  });
});
