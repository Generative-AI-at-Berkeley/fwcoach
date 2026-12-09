import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it } from 'vitest';

import { failures, runChaos } from '../test/chaos/harness.js';

// A short run so a broken harness or a gross durability bug fails every PR.
// The 200-kill run is `pnpm --filter @fwcoach/collector test:chaos`, nightly in CI.
it('stores every event exactly once after 20 kill -9s during collect and flush', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'fwcoach-chaos-'));
  const report = await runChaos({ kills: 20, seed: 20261204, workDir });

  expect(failures(report)).toEqual([]);
  expect(report.stored).toBeGreaterThan(0);
  rmSync(workDir, { recursive: true, force: true });
}, 60_000);
