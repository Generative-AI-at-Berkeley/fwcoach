import { type DeliveryMessage, TelemetryEvent, wrap } from '@fwcoach/contracts';

import type { HarnessAdapter } from './adapters/types.js';
import { readBuffered } from './buffer/disk-buffer.js';
import { MemoryBuffer } from './buffer/memory-buffer.js';
import type { CollectorConfig } from './config.js';
import { readCursors } from './cursors.js';
import { collectOnce, type DaemonDeps, type DeviceIdentity } from './daemon.js';
import type { Logger } from './logger.js';
import type { KnownCatalog } from './policy/content-level.js';

export interface DryRunOptions {
  config: CollectorConfig;
  adapters: HarnessAdapter[];
  logger: Logger;
  agentVersion: string;
  device: DeviceIdentity;
  catalog?: KnownCatalog;
}

/**
 * The messages one `fwcoach run --once` would send now, after the content
 * policy, in the order it would send them: what is still buffered from
 * earlier passes, then what the adapters find past their saved cursors. Sends
 * nothing and writes nothing, so the next real run sends everything printed.
 * A daemon also sends a heartbeat each pass, which this does not predict.
 */
export async function dryRun(
  options: DryRunOptions,
  signal: AbortSignal,
): Promise<DeliveryMessage[]> {
  const buffer = new MemoryBuffer(options.config.bufferMaxBytes);
  await buffer.append(readBuffered(options.config.stateDir));
  const deps: DaemonDeps = {
    ...options,
    buffer,
    cursors: readCursors(options.config.stateDir),
    uploader: { upload: () => Promise.reject(new Error('A dry run sends nothing.')) },
  };
  await collectOnce(deps, signal);
  const events = await buffer.peek({
    maxEvents: Number.MAX_SAFE_INTEGER,
    maxBytes: Number.MAX_SAFE_INTEGER,
    ides: options.config.uploadIdes,
  });
  // The policy rebuilds events in its own key order. DiskBuffer parses each
  // event on the way out, which puts the keys in schema order, so the real
  // run sends that. Parse here too, or the printed bytes differ from the sent ones.
  return events.map((event) => wrap(TelemetryEvent.parse(event)));
}
