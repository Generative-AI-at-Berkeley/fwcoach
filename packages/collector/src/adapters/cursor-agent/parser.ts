import { EventType } from '@fwcoach/contracts';

import { UNKNOWN } from '../cursor/values.js';
import { ArtifactKind, InvocationSource } from '../invocation.js';
import type { Observation } from '../types.js';

/**
 * A transcript line is `{role, message: {content: [...]}}`. The blocks hold
 * prompt text, response text and tool arguments. Only a tool call's name is
 * read, plus the subagent type on the subagent tool.
 * See docs/formats/cursor.md.
 */

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

// Tool and subagent type names. Anything else could be free text.
const SAFE_NAME = /^[\w.:-]{1,128}$/;
const safeName = (v: unknown): string | undefined =>
  typeof v === 'string' && SAFE_NAME.test(v) ? v : undefined;

/** `content[].type` of a tool call. */
const TOOL_USE = 'tool_use';

/** Tool names that start a subagent. Both are in use across Cursor versions. */
const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(['Task', 'Subagent']);

/** The parts of an observation that depend on the file, not the line. */
export type Base = Pick<Observation, 'session' | 'subagent'> & {
  /** Leading parts of every source key from this file. */
  scope: readonly string[];
  /** Used when the line has no timestamp of its own, which is the normal case. */
  fallbackTime: string;
};

export interface Parsed {
  observations: Observation[];
  /** Complete lines that were not a JSON object. */
  malformed: number;
}

/** `firstLine` is the 1-based number of `lines[0]` in the file, so source keys are stable. */
export function parseLines(lines: readonly string[], firstLine: number, base: Base): Parsed {
  const parsed: Parsed = { observations: [], malformed: 0 };
  lines.forEach((line, index) => {
    if (line.trim() === '') return;
    let rec: unknown;
    try {
      rec = JSON.parse(line);
    } catch {
      parsed.malformed += 1;
      return;
    }
    if (!isObject(rec)) {
      parsed.malformed += 1;
      return;
    }
    const message = isObject(rec['message']) ? rec['message'] : {};
    const content = Array.isArray(message['content']) ? message['content'] : [];
    const occurredAt = timeOf(rec['timestamp']) ?? base.fallbackTime;
    content.forEach((block: unknown, blockIndex) => {
      if (!isObject(block) || block['type'] !== TOOL_USE) return;
      parsed.observations.push({
        session: base.session,
        ...(base.subagent && { subagent: base.subagent }),
        occurredAt,
        sourceKey: [...base.scope, firstLine + index, blockIndex],
        ...toolCall(block),
      });
    });
  });
  return parsed;
}

function timeOf(value: unknown): string | undefined {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

/**
 * The transcript records the call, not its result, so there is no duration
 * and no way to tell a failed call from a finished one.
 */
function toolCall(block: Json): Pick<Observation, 'type' | 'msg' | 'data'> {
  const name = safeName(block['name']);
  if (name !== undefined && SUBAGENT_TOOLS.has(name)) {
    const input = isObject(block['input']) ? block['input'] : {};
    const type = safeName(input['subagent_type']);
    return {
      type: EventType.AgentInvoked,
      msg: 'agent invoked',
      data: {
        artifact: { name: type ?? UNKNOWN, type: ArtifactKind.Agent, resolved: type !== undefined },
        invocation: { source: InvocationSource.Tool },
        tool: { name },
      },
    };
  }
  return {
    type: EventType.PostToolUse,
    msg: 'tool used',
    data: { artifacts: [], tool: { name: name ?? UNKNOWN } },
  };
}
