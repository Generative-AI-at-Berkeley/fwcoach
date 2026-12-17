import { ClaudeCodeAdapter } from './claude-code/index.js';
import { CursorAdapter } from './cursor/index.js';
import { CursorAgentAdapter } from './cursor-agent/index.js';
import { KiroAdapter } from './kiro/index.js';
import type { DeviceIdentity } from '../daemon.js';
import type { Logger } from '../logger.js';
import { defaultScanners } from '../skills/scanners.js';
import { InventoryAdapter } from '../skills/snapshot.js';
import type { HarnessAdapter } from './types.js';

// Cursor Agent (the CLI) is its own harness per the spec (6.2), so the
// dashboards can tell IDE work from terminal work.
export function defaultAdapters(
  options: { logger?: Logger; device?: Pick<DeviceIdentity, 'id'> } = {},
): HarnessAdapter[] {
  const sessions = [
    new ClaudeCodeAdapter(options),
    new CursorAdapter(options),
    new CursorAgentAdapter(options),
    new KiroAdapter(options),
  ];
  // The inventory needs the device ID for its event IDs, so it only runs in the daemon.
  const { device, logger } = options;
  if (device === undefined) return sessions;
  const extra = logger === undefined ? {} : { logger };
  const inventories = defaultScanners(extra).map(
    (scanner) => new InventoryAdapter({ scanner, device, ...extra }),
  );
  return [...sessions, ...inventories];
}
