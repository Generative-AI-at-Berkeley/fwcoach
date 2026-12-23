import { readFileSync } from 'node:fs';

import { z } from 'zod';

import type { Logger } from '../logger.js';
import type { KnownCatalog } from './content-level.js';

// A catalog name goes out as it is at L1, so it gets the same shape the
// policy wants from any identifier: no whitespace, no slashes, no paths.
const Name = z.string().regex(/^[\w.:@+-]{1,257}$/);

/**
 * The names the content policy may send at L1 (ADR 0015). The file ships
 * with the collector package, next to the app, and FWCOACH_CATALOG_PATH
 * points at it. The names are Freshworks's, so the repo never holds the
 * real list.
 */
export const KnownCatalogFile = z.strictObject({
  /** Skill, command and subagent names. A plugin skill is `<plugin>:<name>`. */
  names: z.array(Name).default([]),
  /** Tool names beyond the per-harness built-in list. */
  tools: z.array(Name).default([]),
  /** MCP server names, for example `github`. */
  mcpServers: z.array(Name).default([]),
});
export type KnownCatalogFile = z.infer<typeof KnownCatalogFile>;

/**
 * Reads the catalog once, at start. No path means no catalog, so every
 * skill, command, subagent and MCP name goes out masked. A path that does
 * not hold a valid catalog throws: the collector would otherwise run
 * masking names nobody meant to mask, and nothing would say why.
 */
export function loadKnownCatalog(path: string | undefined, logger: Logger): KnownCatalog {
  if (path === undefined) {
    logger.info('no catalog configured, so skill and MCP names go out as custom');
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error('Could not read the catalog. Check FWCOACH_CATALOG_PATH.', { cause: error });
  }
  const file = KnownCatalogFile.safeParse(parsed);
  if (!file.success) {
    throw new Error(
      `Invalid catalog. Fix the file FWCOACH_CATALOG_PATH names.\n${z.prettifyError(file.error)}`,
    );
  }
  const catalog = {
    names: new Set(file.data.names),
    tools: new Set(file.data.tools),
    mcpServers: new Set(file.data.mcpServers),
  };
  logger.info(
    {
      names: catalog.names.size,
      tools: catalog.tools.size,
      mcpServers: catalog.mcpServers.size,
    },
    'catalog loaded',
  );
  return catalog;
}
