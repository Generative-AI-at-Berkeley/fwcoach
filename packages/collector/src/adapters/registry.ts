import { ClaudeCodeAdapter } from './claude-code/index.js';
import { CursorAdapter } from './cursor/index.js';
import { CursorAgentAdapter } from './cursor-agent/index.js';
import { KiroAdapter } from './kiro/index.js';
import type { Logger } from '../logger.js';
import type { HarnessAdapter } from './types.js';

// Cursor Agent (the CLI) is its own harness per the spec (6.2), so the
// dashboards can tell IDE work from terminal work.
export function defaultAdapters(options: { logger?: Logger } = {}): HarnessAdapter[] {
  return [
    new ClaudeCodeAdapter(options),
    new CursorAdapter(options),
    new CursorAgentAdapter(options),
    new KiroAdapter(options),
  ];
}
