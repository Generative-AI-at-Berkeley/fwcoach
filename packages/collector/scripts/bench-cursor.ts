/**
 * pnpm --filter @fwcoach/collector bench:cursor [--dir <folder>] [--size-mb 1024]
 *
 * The AG-3 benchmark: a 1 GB Cursor `state.vscdb` must parse in under 30 s
 * cold and 3 s warm. Builds the synthetic database with fillSynthetic when
 * `--dir` has none, then times the Cursor IDE adapter:
 *
 * - cold: no saved cursor. Passes run back to back until the cursor stops
 *   moving, and the time is their sum. In the daemon the same passes are
 *   spread over its collection interval.
 * - warm: from the caught-up cursor, one pass with nothing new and one pass
 *   after one new session is written.
 *
 * Results are kept in docs/formats/cursor.md, "Performance".
 */
import { existsSync, statSync } from 'node:fs';
import { cpus, loadavg, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';

import { CursorAdapter } from '../src/adapters/cursor/index.js';
import type { Cursor } from '../src/adapters/types.js';
import { fillSynthetic } from './cursor-state-db.js';

const COLD_LIMIT_MS = 30_000;
const WARM_LIMIT_MS = 3_000;
// Far above the session count of a few GB, so the warm run's session never
// collides with one from the main fill.
const WARM_SESSION = 1_000_000;

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: join(tmpdir(), 'fwcoach-cursor-bench') },
    'size-mb': { type: 'string', default: '1024' },
    'padding-per-bubble': { type: 'string', default: '4096' },
  },
});
const dir = values.dir;
const padding = Number(values['padding-per-bubble']);
const dbPath = join(dir, 'globalStorage', 'state.vscdb');

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(2)} s`;
}

function load(): string {
  return loadavg()
    .map((n) => n.toFixed(2))
    .join(' ');
}

if (!existsSync(dbPath)) {
  const started = performance.now();
  const filled = fillSynthetic(dir, {
    targetBytes: Number(values['size-mb']) * 1024 * 1024,
    paddingPerBubble: padding,
  });
  console.log(
    `generated ${String(filled.sessions)} sessions, ${String(filled.rows)} rows in ${seconds(performance.now() - started)}`,
  );
}

const signal = new AbortController().signal;
const adapter = new CursorAdapter({ userDir: dir });

async function pass(since: Cursor | undefined) {
  const started = performance.now();
  const result = await adapter.collect({ since, signal });
  return { ms: performance.now() - started, ...result };
}

const cpu = cpus();
const memory = Math.round(totalmem() / 1024 ** 3);
console.log(
  `machine: ${cpu[0]?.model ?? 'unknown cpu'}, ${String(cpu.length)} cores, ${String(memory)} GB`,
);
console.log(`node ${process.version}, ${process.platform} ${process.arch}`);
console.log(`load average at start: ${load()}`);
console.log(`database: ${String(Math.round(statSync(dbPath).size / 1024 / 1024))} MB`);

const detectStarted = performance.now();
const detected = await adapter.detect();
console.log(
  `detect: ${seconds(performance.now() - detectStarted)}, formats ${detected.formats.join(',')}`,
);

let cursor: Cursor | undefined;
let coldMs = 0;
let passes = 0;
let observations = 0;
let slowest = 0;
for (;;) {
  const result = await pass(cursor);
  coldMs += result.ms;
  passes += 1;
  observations += result.observations.length;
  slowest = Math.max(slowest, result.ms);
  if (isDeepStrictEqual(result.cursor, cursor)) break;
  cursor = result.cursor;
}
console.log(
  `cold: ${seconds(coldMs)} over ${String(passes)} passes (slowest ${seconds(slowest)}), ${String(observations)} observations`,
);

const idle = await pass(cursor);
console.log(
  `warm, nothing new: ${seconds(idle.ms)}, ${String(idle.observations.length)} observations`,
);

fillSynthetic(dir, { targetBytes: 1, firstSession: WARM_SESSION, paddingPerBubble: padding });
const fresh = await pass(idle.cursor);
console.log(
  `warm, one new session: ${seconds(fresh.ms)}, ${String(fresh.observations.length)} observations`,
);
console.log(`load average at end: ${load()}`);

const warmMs = Math.max(idle.ms, fresh.ms);
const ok = coldMs < COLD_LIMIT_MS && warmMs < WARM_LIMIT_MS;
console.log(ok ? 'within the AG-3 targets' : 'over the AG-3 targets (30 s cold, 3 s warm)');
process.exitCode = ok ? 0 : 1;
