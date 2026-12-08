import { join } from 'node:path';

import { ClaudeCodeAdapter } from '../adapters/claude-code/index.js';
import type { Logger } from '../logger.js';
import { buildReport, countInvocations, formatReport } from './report.js';
import { defaultScanners, scanAll } from './scanners.js';

export interface SkillsCommandOptions {
  /** The user's home folder. Defaults to the real one. */
  home?: string;
  /** Repos to include for workspace skills, usually the current folder. */
  workspaceRoots: readonly string[];
  signal: AbortSignal;
  logger?: Pick<Logger, 'warn'>;
}

/**
 * `fwcoach skills`. Fully offline: it scans installed skills and reads
 * session files on this machine. No buffer, no uploader, no network.
 */
export async function skillsCommand(options: SkillsCommandOptions): Promise<string> {
  const extra = {
    ...(options.home !== undefined && { home: options.home }),
    ...(options.logger !== undefined && { logger: options.logger }),
  };
  const skills = await scanAll(defaultScanners(extra), options.workspaceRoots, options.logger);
  const claude = new ClaudeCodeAdapter({
    ...(options.home !== undefined && { root: join(options.home, '.claude') }),
    ...(options.logger !== undefined && { logger: options.logger }),
  });
  const invocations = await countInvocations([claude], options.signal);
  return formatReport(buildReport(skills, invocations));
}
