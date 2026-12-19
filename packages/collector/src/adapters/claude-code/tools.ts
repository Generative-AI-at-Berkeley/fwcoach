import { EventType, type ToolDenial, ToolDenialKind, ToolFailureType } from '@fwcoach/contracts';

import type { Observation } from '../types.js';
import { type AgentLookup, type Base, isObject, type Json, type Pending, str } from './record.js';
import { ArtifactKind, InvocationSource } from '../invocation.js';
import { AGENT_TOOLS, SKILL_TOOL } from './values.js';

// An interrupted session never sends some results. Bound what we carry.
// Pending calls are also cleared at each process exit (parser.ts).
export const MAX_PENDING = 500;

// A typed slash command is a prompt that starts with these tags. Only the
// name is read. <command-args> holds what the user typed and is never read.
const COMMAND_START = /^<command-(?:message|name)>/;
const COMMAND_TAG = /<command-name>([^<]{0,256})<\/command-name>/;
// A command name is `name` or `plugin:name`. Anything else, like a path the
// tag happened to hold, is skipped so it never becomes artifact.name.
const COMMAND_NAME = /^\/?([\w.:-]{1,200})$/;

// A skill ID is `name` or `plugin:name`. commandName is whatever the model
// passed to the Skill tool, so a failed call can hold free text or a path.
const SKILL_NAME = /^[\w.-]{1,128}(:[\w.-]{1,128})?$/;

// A tool name, an agent type and an agent status are short identifiers too.
// They come from the model's call, a meta.json and the result record, so
// anything else could be text and is refused the same way.
const PLAIN_NAME = /^[\w.:-]{1,128}$/;

const denialKinds = new Set<string>(Object.values(ToolDenialKind));

/** Sent in place of a name that was refused. */
const UNKNOWN = 'unknown';

/** Called when a name was refused. Counted and logged by the adapter, never with the name. */
export type OnUnsafeName = () => void;

/** The value if it is a plain name. Otherwise nothing, and the refusal is counted. */
function plain(value: string | undefined, onUnsafeName: OnUnsafeName): string | undefined {
  if (value === undefined || PLAIN_NAME.test(value)) return value;
  onUnsafeName();
  return undefined;
}

/** `<plugin>:<name>` IDs name their plugin. A user or project skill has no prefix. */
function pluginOf(id: string): string | undefined {
  const at = id.indexOf(':');
  return at > 0 ? id.slice(0, at) : undefined;
}

/** Remembers each tool call's name and start, until its result arrives. Never its input. */
export function onAssistant(content: unknown[], timestamp: string, pending: Pending): void {
  for (const block of content) {
    if (!isObject(block) || block['type'] !== 'tool_use') continue;
    const id = str(block['id']);
    const name = str(block['name']);
    if (id === undefined || name === undefined) continue;
    pending[id] = [name, timestamp];
    const ids = Object.keys(pending);
    if (ids.length > MAX_PENDING) Reflect.deleteProperty(pending, ids[0] as string);
  }
}

export function onUser(
  rec: Json,
  content: unknown,
  timestamp: string,
  pending: Pending,
  agentType: AgentLookup,
  base: Base,
  onUnsafeName: OnUnsafeName = () => undefined,
): Observation[] {
  if (typeof content === 'string') {
    if (rec['isMeta'] === true || !COMMAND_START.test(content)) return [];
    const tag = COMMAND_TAG.exec(content)?.[1];
    if (tag === undefined) return [];
    const name = COMMAND_NAME.exec(tag)?.[1];
    if (name === undefined) {
      onUnsafeName();
      return [];
    }
    const plugin = pluginOf(name);
    return [
      {
        ...base(EventType.CommandInvoked, 'command invoked'),
        data: {
          artifact: { name, type: ArtifactKind.Command, resolved: true, ...(plugin && { plugin }) },
          invocation: { source: InvocationSource.Typed },
        },
      },
    ];
  }
  if (!Array.isArray(content)) return [];
  const out: Observation[] = [];
  content.forEach((block, index) => {
    if (!isObject(block) || block['type'] !== 'tool_result') return;
    const id = str(block['tool_use_id']);
    const call = id === undefined ? undefined : pending[id];
    // A result whose call we never saw cannot be named, so it is skipped.
    if (id === undefined || call === undefined) return;
    Reflect.deleteProperty(pending, id);
    const result = toolResult(rec, block, call, timestamp, agentType, onUnsafeName);
    out.push({
      ...base(result.type, result.msg, index),
      ...(result.denial && { denial: result.denial }),
      data: result.data,
    });
  });
  return out;
}

function toolResult(
  rec: Json,
  block: Json,
  [called, startedAt]: [string, string],
  finishedAt: string,
  lookupAgent: AgentLookup,
  onUnsafeName: OnUnsafeName,
): Pick<Observation, 'type' | 'msg' | 'data' | 'denial'> {
  const name = plain(called, onUnsafeName) ?? UNKNOWN;
  const elapsed = Date.parse(finishedAt) - Date.parse(startedAt);
  const duration = elapsed >= 0 ? { duration_ms: elapsed } : {};
  // A failed tool's toolUseResult is its error text. Only read it as an object.
  const detail = isObject(rec['toolUseResult']) ? rec['toolUseResult'] : {};
  // A boolean only on Bash results that are objects. On a failure the result is
  // a string, so this is usually missing exactly there (docs/formats/claude-code.md).
  // Since 2.1.328 a tool the user cut short by sending a message has
  // `interruptedBySendNow: true` on the result record, for any tool.
  const interrupted =
    rec['interruptedBySendNow'] === true
      ? true
      : typeof detail['interrupted'] === 'boolean'
        ? detail['interrupted']
        : undefined;
  const denial = denialOf(rec);

  if (block['is_error'] === true || interrupted === true || denial !== undefined) {
    // Apart from an interrupt or a denial, Claude Code records no failure reason
    // as a field. Leave both out rather than guess: a missing value means not
    // recorded, never false or "error".
    const failureType =
      denial !== undefined
        ? ToolFailureType.Denied
        : interrupted === true
          ? ToolFailureType.Interrupt
          : undefined;
    return {
      type: EventType.ToolFailed,
      msg: 'tool failed',
      ...(denial && { denial }),
      data: {
        tool: {
          name,
          ...(failureType !== undefined && { failure_type: failureType }),
          ...(interrupted !== undefined && { is_interrupt: interrupted }),
          ...duration,
        },
      },
    };
  }

  // The result repeats the skill ID the model asked for, so the call's input is never read.
  // `<plugin>:<skill>` matches the inventory ID AG-4 joins on.
  const requested = name === SKILL_TOOL ? str(detail['commandName']) : undefined;
  if (requested !== undefined) {
    const safe = SKILL_NAME.test(requested);
    if (!safe) onUnsafeName();
    const skill = safe ? requested : UNKNOWN;
    const plugin = safe ? pluginOf(skill) : undefined;
    return {
      type: EventType.CommandInvoked,
      msg: 'skill invoked',
      data: {
        artifact: {
          name: skill,
          type: ArtifactKind.Skill,
          resolved: detail['success'] === true,
          ...(plugin && { plugin }),
        },
        invocation: { source: InvocationSource.Tool },
      },
    };
  }

  if (AGENT_TOOLS.has(name)) {
    const agentId = str(detail['agentId']);
    // From the subagent's meta.json, so the Agent tool's input is never read.
    const agentType = plain(agentId === undefined ? undefined : lookupAgent(agentId), onUnsafeName);
    // A status that is not a plain word is treated as not recorded, so the run block is left out.
    const status = plain(str(detail['status']), onUnsafeName);
    // A background agent returns at once, so the call's duration says nothing about the run.
    const ran = detail['isAsync'] !== true && status !== undefined && 'duration_ms' in duration;
    return {
      type: EventType.AgentInvoked,
      msg: 'agent invoked',
      data: {
        artifact: {
          name: agentType ?? UNKNOWN,
          type: ArtifactKind.Agent,
          resolved: agentType !== undefined,
        },
        invocation: { source: InvocationSource.Tool },
        tool: { name },
        ...(ran && {
          subagent: {
            duration_ms: duration.duration_ms,
            model: str(detail['resolvedModel']) ?? null,
            status,
          },
        }),
      },
    };
  }

  return {
    type: EventType.PostToolUse,
    msg: 'tool used',
    data: { artifacts: [], tool: { name, ...duration } },
  };
}

/**
 * A denied tool call has `toolDenialKind` on its result record, and usually
 * `toolDenialBeforeRun` (first seen between 2.1.295 and 2.1.339). A kind we do not know is left out, but
 * the call is still a denial.
 */
function denialOf(rec: Json): ToolDenial | undefined {
  const kind = str(rec['toolDenialKind']);
  if (kind === undefined) return undefined;
  const beforeRun = rec['toolDenialBeforeRun'];
  return {
    ...(denialKinds.has(kind) && { kind: kind as ToolDenialKind }),
    ...(typeof beforeRun === 'boolean' && { before_run: beforeRun }),
  };
}
