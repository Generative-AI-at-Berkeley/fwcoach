// Child process for the kill -9 test in disk-buffer.test.ts. Appends forever
// and prints each event ID only after its append resolved, so every printed
// ID is one the buffer promised to keep.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { TelemetryEvent } from '@fwcoach/contracts';

import { createLogger } from '../src/logger.js';
import { DiskBuffer } from '../src/buffer/disk-buffer.js';

const require = createRequire(import.meta.url);
const base = TelemetryEvent.parse(
  JSON.parse(
    readFileSync(require.resolve('@fwcoach/contracts/fixtures/v2/sessionStart.json'), 'utf8'),
  ),
);
const stateDir = process.argv[2];
if (stateDir === undefined) throw new Error('Usage: buffer-crash-writer.ts <stateDir>');
const buffer = DiskBuffer.open(stateDir, 100_000_000, createLogger('silent'));

for (let n = 0; ; n++) {
  const event_id = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  await buffer.append([{ ...base, event_id }]);
  process.stdout.write(`${event_id}\n`);
}
