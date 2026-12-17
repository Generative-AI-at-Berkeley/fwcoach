import { open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

import type { InstalledSkill } from './inventory.js';
import { errorCode, frontMatter } from './scanners.js';

/**
 * A source of published skills to compare local usage against (spec 6.4, P1).
 * The Freshworks catalog is Git-backed and distributed through their internal
 * plugin marketplace. We build against a mock with the public Claude Code
 * marketplace layout (packages/testkit/fixtures/marketplace/); the real
 * location arrives as configuration.
 *
 * Lookups are triggered only by a local signal, an installed plugin skill
 * whose catalog version may be newer (`updatesAvailable`), never by browsing.
 */
export interface CatalogEntry {
  id: string;
  name: string;
  plugin: string;
  version: string;
  description: string | null;
  publishedAt: string | null;
}

export interface CatalogProvider {
  readonly name: string;
  /** Hosts this provider may contact. Checked before every request; extend it, never remove it. */
  readonly allowedHosts: readonly string[];
  lookup(skillIds: readonly string[]): Promise<CatalogEntry[]>;
}

/** Thrown before any request to a host outside the provider's allowedHosts. */
export class CatalogHostError extends Error {
  constructor(readonly host: string) {
    super(`Catalog host not allowed: ${host}. Add it to the catalog's allowedHosts.`);
    this.name = 'CatalogHostError';
  }
}

/** Where catalog files are read from. Paths are relative to the marketplace root. */
export interface CatalogSource {
  /** Hosts this source requests from, checked before every request. Empty for a local folder. */
  readonly allowedHosts: readonly string[];
  /**
   * The file's text, or null if it does not exist or is too big to be a
   * catalog file. Any other failure (permissions, HTTP errors) is thrown.
   */
  readText(path: string): Promise<string | null>;
}

// Catalog files are small JSON and Markdown. Anything bigger is not one.
const MAX_FILE_BYTES = 1024 * 1024;
const SAFE_NAME = /^[\w.-]{1,128}$/;

/** A marketplace checked out on disk, like the testkit mock. No network at all. */
export class DirectorySource implements CatalogSource {
  readonly allowedHosts: readonly string[] = [];

  constructor(private readonly root: string) {}

  async readText(path: string): Promise<string | null> {
    try {
      const rootReal = await realpath(this.root);
      const real = await realpath(join(this.root, path));
      const rel = relative(rootReal, real);
      // A plugin `source` that points outside the marketplace is refused.
      if (rel.startsWith('..') || isAbsolute(rel)) return null;
      // One handle for the check and the read, so the file cannot change in between.
      const handle = await open(real, 'r');
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > MAX_FILE_BYTES) return null;
        return await handle.readFile('utf8');
      } finally {
        await handle.close();
      }
    } catch (error) {
      // Missing is "not in the catalog". Anything else (EACCES, EIO) is a
      // broken catalog, and reporting it as empty would hide that.
      if (errorCode(error) === 'ENOENT') return null;
      throw error;
    }
  }
}

/**
 * A marketplace served over HTTPS, read file by file. The host of every URL is
 * checked against `allowedHosts` before the request is made.
 */
export class HttpSource implements CatalogSource {
  constructor(
    private readonly baseUrl: string,
    readonly allowedHosts: readonly string[],
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async readText(path: string): Promise<string | null> {
    const url = new URL(path, this.baseUrl.endsWith('/') ? this.baseUrl : `${this.baseUrl}/`);
    assertAllowedHost(url, this.allowedHosts);
    const res = await this.fetchImpl(url, { redirect: 'error' });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Catalog request failed with HTTP ${String(res.status)}.`);
    return readCapped(res, MAX_FILE_BYTES);
  }
}

/**
 * The body as text, or null once it passes `maxBytes`. Counts bytes as they
 * arrive, so an oversized or endless body is never held in memory whole.
 */
async function readCapped(res: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel();
    return null;
  }
  if (res.body === null) return '';
  const reader: ReadableStreamDefaultReader<Uint8Array> = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The check every catalog request goes through. Exported so tests can call it directly. */
export function assertAllowedHost(url: URL, allowedHosts: readonly string[]): void {
  if (url.protocol !== 'https:' || !allowedHosts.includes(url.hostname)) {
    throw new CatalogHostError(url.hostname);
  }
}

interface MarketplacePlugin {
  name: string;
  source: string;
  version: string | null;
}

/**
 * A plugin marketplace: `.claude-plugin/marketplace.json` lists the plugins,
 * and each plugin folder holds `.claude-plugin/plugin.json` and
 * `skills/<name>/SKILL.md`.
 */
export class MarketplaceCatalog implements CatalogProvider {
  constructor(
    readonly name: string,
    private readonly source: CatalogSource,
  ) {}

  /** The source's own list, so what is declared is what is enforced. */
  get allowedHosts(): readonly string[] {
    return this.source.allowedHosts;
  }

  async lookup(skillIds: readonly string[]): Promise<CatalogEntry[]> {
    const plugins = await this.plugins();
    const entries: CatalogEntry[] = [];
    const meta = new Map<string, { version: string | null; publishedAt: string | null }>();
    for (const id of skillIds) {
      const colon = id.indexOf(':');
      if (colon <= 0) continue;
      const pluginName = id.slice(0, colon);
      const skillName = id.slice(colon + 1);
      const plugin = plugins.get(pluginName);
      if (plugin === undefined || !SAFE_NAME.test(skillName)) continue;

      let info = meta.get(pluginName);
      if (info === undefined) {
        info = await this.pluginInfo(plugin);
        meta.set(pluginName, info);
      }
      const version = info.version ?? plugin.version;
      if (version === null) continue;
      const skill = await this.source.readText(`${plugin.source}/skills/${skillName}/SKILL.md`);
      if (skill === null) continue;
      entries.push({
        id,
        name: skillName,
        plugin: pluginName,
        version,
        description: frontMatter(skill).meta['description'] ?? null,
        publishedAt: info.publishedAt,
      });
    }
    return entries;
  }

  private async plugins(): Promise<Map<string, MarketplacePlugin>> {
    const text = await this.source.readText('.claude-plugin/marketplace.json');
    const parsed = parseJson(text, 'marketplace.json');
    const list = parsed?.['plugins'];
    const out = new Map<string, MarketplacePlugin>();
    if (!Array.isArray(list)) return out;
    for (const item of list as unknown[]) {
      if (typeof item !== 'object' || item === null) continue;
      const p = item as Record<string, unknown>;
      const name = p['name'];
      const source = p['source'];
      if (typeof name !== 'string' || !SAFE_NAME.test(name)) continue;
      // Only relative sources inside this marketplace. Git URLs to other repos are not followed.
      if (typeof source !== 'string' || !/^\.\/[\w./-]+$/.test(source) || source.includes('..')) {
        continue;
      }
      const version = typeof p['version'] === 'string' ? p['version'] : null;
      out.set(name, { name, source: source.replace(/^\.\//, '').replace(/\/$/, ''), version });
    }
    return out;
  }

  private async pluginInfo(
    plugin: MarketplacePlugin,
  ): Promise<{ version: string | null; publishedAt: string | null }> {
    const parsed = parseJson(
      await this.source.readText(`${plugin.source}/.claude-plugin/plugin.json`),
      'plugin.json',
    );
    const version = parsed?.['version'];
    const updated = parsed?.['updatedAt'];
    return {
      version: typeof version === 'string' ? version : null,
      publishedAt: typeof updated === 'string' ? updated : null,
    };
  }
}

export interface AvailableUpdate {
  skill: InstalledSkill;
  installedVersion: string;
  catalog: CatalogEntry;
}

/**
 * The one trigger for catalog lookups: installed plugin skills whose version
 * is known locally. Asks the catalog once, for those IDs only, and returns the
 * ones with a newer published version.
 */
export async function updatesAvailable(
  installed: readonly InstalledSkill[],
  catalog: CatalogProvider,
): Promise<AvailableUpdate[]> {
  const candidates = installed.filter(
    (s): s is InstalledSkill & { version: string } =>
      s.plugin !== null && typeof s.version === 'string',
  );
  if (candidates.length === 0) return [];
  const entries = await catalog.lookup(candidates.map((s) => s.id));
  const byId = new Map(entries.map((e) => [e.id, e]));
  const updates: AvailableUpdate[] = [];
  for (const skill of candidates) {
    const entry = byId.get(skill.id);
    if (entry !== undefined && compareVersions(entry.version, skill.version) > 0) {
      updates.push({ skill, installedVersion: skill.version, catalog: entry });
    }
  }
  return updates;
}

/** Compares dotted numeric versions (1.10.0 > 1.9.2). Pre-release suffixes are ignored. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) =>
    v
      .replace(/^v/, '')
      .split(/[-+]/, 1)
      .join('')
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** A missing file is null. A file that is there but is not a JSON object is a broken catalog. */
function parseJson(text: string | null, file: string): Record<string, unknown> | null {
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Catalog ${file} is not valid JSON. Check the marketplace.`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Catalog ${file} is not a JSON object. Check the marketplace.`);
  }
  return parsed as Record<string, unknown>;
}
