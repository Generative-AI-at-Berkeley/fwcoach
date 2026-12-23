/**
 * pnpm --filter @fwcoach/collector gen:cursor-fixture --dir <folder> [--size-mb 64] [--version 16]
 *
 * Writes a synthetic Cursor user folder (`<folder>/globalStorage/state.vscdb`)
 * in the layout of docs/formats/cursor.md. `--version` sets the composer `_v`:
 * 13 and 16 are the two seen on a real install. Content fields hold CANARY
 * strings, never real data. The unit tests build their databases with the
 * same code (cursor-state-db.ts).
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { fillSynthetic } from './cursor-state-db.js';

const { values } = parseArgs({
  options: {
    dir: { type: 'string' },
    'size-mb': { type: 'string', default: '64' },
    version: { type: 'string', default: '16' },
    'padding-per-bubble': { type: 'string', default: '4096' },
  },
});

const dir = values.dir;
if (dir === undefined) {
  console.error('Missing --dir. Give the folder to write the Cursor user folder into.');
  process.exit(2);
}
if (existsSync(join(dir, 'globalStorage', 'state.vscdb'))) {
  console.error(`${dir} already has a state.vscdb. Remove it or pick another --dir.`);
  process.exit(2);
}

const started = performance.now();
const result = fillSynthetic(dir, {
  targetBytes: Number(values['size-mb']) * 1024 * 1024,
  composerVersion: Number(values.version),
  paddingPerBubble: Number(values['padding-per-bubble']),
});
const seconds = ((performance.now() - started) / 1000).toFixed(1);
const megabytes = Math.round(result.valueBytes / 1024 / 1024);
console.log(
  `Wrote ${String(result.sessions)} sessions, ${String(result.rows)} rows, ${String(megabytes)} MB of values in ${seconds} s.`,
);
