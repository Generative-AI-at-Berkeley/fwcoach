import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const LOG_LIMIT = 10 * 1024 * 1024;

/**
 * Runs launch-agent.sh beside a stub node that prints one line and saves its
 * arguments, with HOME in a temp dir.
 */
function launch(existingLog: string | null, catalog = false): { pkg: string; logDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'fwcoach-launch-'));
  const pkg = join(root, 'pkg');
  const home = join(root, 'home');
  const logDir = join(home, 'Library', 'Logs', 'fwcoach');
  mkdirSync(pkg);
  mkdirSync(logDir, { recursive: true });
  copyFileSync(
    fileURLToPath(new URL('../packaging/launch-agent.sh', import.meta.url)),
    join(pkg, 'launch-agent.sh'),
  );
  writeFileSync(
    join(pkg, 'node'),
    `#!/bin/sh\nprintf '%s\\n' "$@" >'${join(pkg, 'args')}'\nprintf '%s' "\${FWCOACH_CATALOG_PATH:-}" >'${join(pkg, 'catalog-env')}'\necho started\n`,
    { mode: 0o755 },
  );
  if (catalog) writeFileSync(join(pkg, 'catalog.json'), '{}');
  if (existingLog !== null) writeFileSync(join(logDir, 'collector.log'), existingLog);

  const run = spawnSync('/bin/sh', [join(pkg, 'launch-agent.sh')], {
    env: { HOME: home, PATH: '/usr/bin:/bin' },
  });

  expect(run.status).toBe(0);
  return { pkg, logDir };
}

describe('launch-agent.sh', () => {
  it('moves a log past 10 MB to collector.log.1 before starting', () => {
    const { logDir } = launch('x'.repeat(LOG_LIMIT + 1));

    expect(statSync(join(logDir, 'collector.log.1')).size).toBe(LOG_LIMIT + 1);
    expect(readFileSync(join(logDir, 'collector.log'), 'utf8')).toBe('started\n');
  });

  it('appends to a log under 10 MB', () => {
    const { logDir } = launch('earlier\n');

    expect(readFileSync(join(logDir, 'collector.log'), 'utf8')).toBe('earlier\nstarted\n');
  });

  it('runs node with the memory flags as arguments, before the app', () => {
    const { pkg } = launch(null);

    expect(readFileSync(join(pkg, 'args'), 'utf8').split('\n')).toEqual([
      '--jitless',
      '--optimize-for-size',
      '--no-memory-reducer',
      '--expose-gc',
      join(pkg, 'app', 'dist', 'main.js'),
      'run',
      '',
    ]);
  });

  it('points FWCOACH_CATALOG_PATH at the bundled catalog when the package has one', () => {
    const withCatalog = launch(null, true);
    expect(readFileSync(join(withCatalog.pkg, 'catalog-env'), 'utf8')).toBe(
      join(withCatalog.pkg, 'catalog.json'),
    );
    const without = launch(null);
    expect(readFileSync(join(without.pkg, 'catalog-env'), 'utf8')).toBe('');
  });
});
