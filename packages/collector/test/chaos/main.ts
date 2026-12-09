// pnpm --filter @fwcoach/collector test:chaos [--kills 200] [--seed N] [--work-dir DIR]
// Prints the report and exits 1 when any event was lost or duplicated. A
// failing run keeps its work directory, and its seed replays the same kill
// schedule (the exact kill points still depend on timing).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { failures, runChaos } from './harness.js';

const { values } = parseArgs({
  options: {
    kills: { type: 'string', default: '200' },
    seed: { type: 'string' },
    'work-dir': { type: 'string' },
  },
});
const kills = Number(values.kills);
const seed = values.seed === undefined ? Math.floor(Math.random() * 2 ** 32) : Number(values.seed);
if (!Number.isSafeInteger(kills) || kills < 0 || !Number.isSafeInteger(seed)) {
  throw new Error('--kills and --seed must be whole numbers.');
}
const workDir = mkdtempSync(join(values['work-dir'] ?? tmpdir(), 'fwcoach-chaos-'));

process.stdout.write(`chaos: ${kills} kills, seed ${seed}, work dir ${workDir}\n`);
const report = await runChaos({ kills, seed, workDir });
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
const failed = failures(report);
if (failed.length === 0) {
  rmSync(workDir, { recursive: true, force: true });
  process.stdout.write('chaos: pass\n');
} else {
  process.stdout.write(`chaos: FAIL: ${failed.join(', ')}. Work dir kept at ${workDir}\n`);
  process.exitCode = 1;
}
