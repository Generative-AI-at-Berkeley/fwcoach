import type { TelemetryEvent } from '@fwcoach/contracts';

import { allowlist, PASS_THROUGH } from './allowlist.js';

/**
 * How much of the engineer's work product may leave the machine (spec 7.3).
 * The engineer is identified at every level. This only governs content.
 *
 *   L0  metrics: counts, durations, timestamps, harness, model, tokens,
 *       credits. No names.
 *   L1  L0 plus tool names, skill, command and subagent names that are in
 *       the catalog (any other goes out as `custom`), tool error categories
 *       and file extensions. The repo folder name is never sent (ADR 0015).
 *   L2  L1 plus prompt and response text. Off unless the engineer opts in,
 *       time-boxed. Not implemented, and must not be until the privacy review
 *       signs off. config.ts refuses it.
 *
 * The agent enforces this locally. The server can ask for less, never more.
 */
export const ContentLevel = { L0: 'L0', L1: 'L1', L2: 'L2' } as const;
export type ContentLevel = (typeof ContentLevel)[keyof typeof ContentLevel];

/**
 * Keys that carry content, paths or tool arguments, compared lowercased with
 * `_` and `-` removed. The per-type tables in allowlist.ts are the policy.
 * This scan only guards the types whose data passes through without a table
 * (daemon_heartbeat, event_rejected): if one of these keys shows up there,
 * the event is dropped rather than sent.
 */
const CONTENT_KEYS = new Set(
  [
    'prompt',
    'prompt_text',
    'response',
    'response_text',
    'message',
    'message_text',
    'content',
    'text',
    'body',
    'file_path',
    'path',
    'notebook_path',
    'cwd',
    'workspace_root',
    'url',
    'uri',
    'command',
    'args',
    'input',
    'tool_input',
    'tool_output',
    'output_text',
    'old_string',
    'new_string',
    'pattern',
    'query',
    'diff',
    'patch',
  ].map(normalizeKey),
);

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, '');
}

// An absolute path, a home-relative path, or a Windows drive path.
const PATH_LIKE = /^(\/|~\/|[a-z]:\\)/i;

export function findContent(value: unknown, at = '$'): string[] {
  if (typeof value === 'string') return PATH_LIKE.test(value) ? [`${at} (path-like value)`] : [];
  if (Array.isArray(value)) return value.flatMap((v, i) => findContent(v, `${at}[${i}]`));
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => [
    ...(CONTENT_KEYS.has(normalizeKey(key)) ? [`${at}.${key}`] : []),
    ...findContent(child, `${at}.${key}`),
  ]);
}

/**
 * `withheld` lists the table paths whose value had the wrong shape and went
 * out as a placeholder. Paths only, never values, so it is safe to count or log.
 */
export type PolicyResult =
  | { action: 'send'; event: TelemetryEvent; withheld: string[] }
  | { action: 'drop'; reason: string };

/**
 * Last check before an event enters the buffer. Rebuilds the event from its
 * type's allowlist (allowlist.ts), so a field no table lists never leaves.
 *
 * `knownNames` are the catalog's skill, command and subagent names. Until the
 * collector reads the catalog it is empty, and every such name goes out as
 * `custom` (ADR 0015).
 */
export function applyPolicy(
  event: TelemetryEvent,
  level: ContentLevel,
  knownNames: ReadonlySet<string> = new Set(),
): PolicyResult {
  if (level === ContentLevel.L2) {
    return { action: 'drop', reason: 'L2 collection is not implemented' };
  }
  const allowed = allowlist(event, { names: level === ContentLevel.L1, knownNames });
  if (!allowed.ok) return { action: 'drop', reason: allowed.reason };
  if (PASS_THROUGH.has(event.event_type)) {
    const found = findContent(allowed.event.data, '$.data');
    if (found.length > 0) {
      return { action: 'drop', reason: `content present at ${found.join(', ')}` };
    }
  }
  return { action: 'send', event: allowed.event, withheld: allowed.withheld };
}
