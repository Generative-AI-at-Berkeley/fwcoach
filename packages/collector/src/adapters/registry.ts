import { ClaudeCodeAdapter } from './claude-code/index.js';
import { CursorAdapter } from './cursor/index.js';
import { KiroAdapter } from './kiro/index.js';
import type { Logger } from '../logger.js';
import { defaultScanners } from '../skills/scanners.js';
import { InventoryAdapter } from '../skills/snapshot.js';
import type { HarnessAdapter } from './types.js';

// TODO(AG-3): Cursor Agent (the CLI) is its own harness per the spec. Add a
// CursorAgentAdapter here, sharing fixtures with CursorAdapter.
export function defaultAdapters(
  options: { logger?: Logger; deviceId?: string } = {},
): HarnessAdapter[] {
  const sessions = [new ClaudeCodeAdapter(options), new CursorAdapter(), new KiroAdapter(options)];
  // The inventory needs the device ID for its event IDs, so it only runs in the daemon.
  const { deviceId, logger } = options;
  if (deviceId === undefined) return sessions;
  const extra = logger === undefined ? {} : { logger };
  const inventories = defaultScanners(extra).map(
    (scanner) => new InventoryAdapter({ scanner, deviceId, ...extra }),
  );
  return [...sessions, ...inventories];
}
