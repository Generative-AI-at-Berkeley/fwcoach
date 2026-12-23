import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { pino } from 'pino';
import { describe, expect, it } from 'vitest';

import { loadKnownCatalog } from './known-catalog.js';

const logger = pino({ level: 'silent' });

function file(text: string): string {
  const path = join(mkdtempSync(join(tmpdir(), 'fwcoach-catalog-')), 'catalog.json');
  writeFileSync(path, text);
  return path;
}

describe('loadKnownCatalog', () => {
  it('reads names, tools and MCP servers into sets', () => {
    const path = file(
      JSON.stringify({ names: ['acme-plugin:review'], mcpServers: ['github', 'aws-docs'] }),
    );
    expect(loadKnownCatalog(path, logger)).toEqual({
      names: new Set(['acme-plugin:review']),
      tools: new Set(),
      mcpServers: new Set(['github', 'aws-docs']),
    });
  });

  it('is empty with no path, so every name is masked', () => {
    expect(loadKnownCatalog(undefined, logger)).toEqual({});
  });

  it('refuses a missing file, bad JSON, an unknown key or a name with a path in it', () => {
    expect(() => loadKnownCatalog(join(tmpdir(), 'fwcoach-no-such-catalog.json'), logger)).toThrow(
      'Could not read the catalog. Check FWCOACH_CATALOG_PATH.',
    );
    expect(() => loadKnownCatalog(file('{'), logger)).toThrow('Could not read the catalog.');
    expect(() => loadKnownCatalog(file('{"skills":[]}'), logger)).toThrow('Invalid catalog.');
    expect(() => loadKnownCatalog(file('{"names":["src/secret"]}'), logger)).toThrow(
      'Invalid catalog.',
    );
  });
});
