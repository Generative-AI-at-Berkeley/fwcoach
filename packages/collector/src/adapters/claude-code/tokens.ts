import { EventType, GenerationStatus } from '@fwcoach/contracts';

import type { Observation } from '../types.js';
import { type Base, count, isObject, type Json, str } from './record.js';

// Claude Code's usage key for each token class, kept apart so prices can differ per class.
const CLASSES = {
  input: 'input_tokens',
  output: 'output_tokens',
  cache_read: 'cache_read_input_tokens',
  cache_write: 'cache_creation_input_tokens',
} as const;

// Claude Code writes this model on a reply it made up locally (an API error,
// an interrupt). No request was sent, so its zeroed usage is not a measurement.
const SYNTHETIC_MODEL = '<synthetic>';

/**
 * One token_usage per API response. Claude Code writes a response as one
 * record per content block, each repeating the same usage, so only the first
 * record of a `message.id` counts. `lastId` is the previous response's ID,
 * carried in the cursor because the blocks of one response are consecutive.
 *
 * A class the record does not report is left out. If none is reported the
 * request is `no-data`, never zero. A `<synthetic>` reply made no request, so
 * it makes no event.
 */
export function tokenUsage(
  rec: Json,
  message: Json,
  lastId: string | undefined,
  scope: readonly string[],
  base: Base,
): { id: string; observation: Observation } | null {
  const id = str(message['id']) ?? str(rec['requestId']);
  if (id === undefined || id === lastId) return null;
  if (message['model'] === SYNTHETIC_MODEL) return null;

  const usage = isObject(message['usage']) ? message['usage'] : {};
  const tokens: Record<string, number> = {};
  for (const [name, key] of Object.entries(CLASSES)) {
    const value = count(usage[key]);
    if (value !== undefined) tokens[name] = value;
  }
  const iterations = usage['iterations'];
  const status =
    Object.keys(tokens).length > 0 ? GenerationStatus.Completed : GenerationStatus.NoData;
  const model = str(message['model']);
  const aborted = rec['isAbortedMidStream'];

  return {
    id,
    observation: {
      ...base(EventType.TokenUsage, 'token usage'),
      // Keyed on the response, not the record, so every block of it maps to one event ID.
      sourceKey: [...scope, id],
      ...(model !== undefined && { model: { name: model } }),
      ...(typeof aborted === 'boolean' && { abortedMidStream: aborted }),
      data: {
        generation: {
          id,
          // One usage entry per server-side iteration of the request. Without
          // the array (older versions, no usage) the record is one request,
          // which is one loop. Length 1 on every real record checked.
          loop_count: Array.isArray(iterations) && iterations.length > 0 ? iterations.length : 1,
          status,
        },
        tokens,
      },
    },
  };
}
