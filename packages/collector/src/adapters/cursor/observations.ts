import { EventType, GenerationStatus } from '@fwcoach/contracts';

import { ArtifactKind, InvocationSource } from '../invocation.js';
import type { Observation } from '../types.js';
import type { BubbleRecord, ComposerRecord, ToolCall, ToolResult } from './records.js';
import { EDIT_TOOL, SUBAGENT_TOOL, ToolStatus, UNKNOWN } from './values.js';

/** Which session a composer's events belong to. */
export interface SessionRef {
  sessionId: string;
  /** The composer the record sits under. Differs from `sessionId` inside a subagent run. */
  composerId: string;
  subagent?: Observation['subagent'];
}

/**
 * A subagent's events roll into the session that started it (ADR 0003). An
 * orphan, whose parent record is gone, is its own session, named after the
 * parent it claims and its own ID so it can never merge into that parent.
 */
export function sessionOf(
  composerId: string,
  composer: ComposerRecord | undefined,
  exists: (composerId: string) => boolean,
): SessionRef {
  const parent = composer?.parent;
  if (parent === undefined) return { sessionId: composerId, composerId };
  return exists(parent)
    ? {
        sessionId: parent,
        composerId,
        subagent: { parentSessionId: parent, subagentId: composerId },
      }
    : {
        sessionId: `${parent}:agent-${composerId}`,
        composerId,
        subagent: { subagentId: composerId, orphan: true },
      };
}

/** Shared parts of every observation from one composer. */
function base(ref: SessionRef, composer: ComposerRecord | undefined) {
  return {
    session: { sessionId: ref.sessionId, conversationId: ref.composerId },
    ...(ref.subagent && { subagent: ref.subagent }),
    ...(composer?.model !== undefined && { model: { name: composer.model } }),
    ...(composer?.repoName !== undefined && { repoName: composer.repoName }),
  };
}

/**
 * One per session, when its first prompt has been sent. A subagent run with a
 * known parent is part of that parent's session and starts none of its own.
 */
export function sessionStart(ref: SessionRef, composer: ComposerRecord): Observation | undefined {
  if (!composer.started || composer.createdAt === undefined) return undefined;
  if (ref.subagent !== undefined && ref.subagent.orphan !== true) return undefined;
  return {
    ...base(ref, composer),
    type: EventType.SessionStart,
    occurredAt: composer.createdAt,
    sourceKey: [ref.sessionId],
    msg: 'session started',
    data: {},
  };
}

/** True when the bubble's event is incomplete without its `agentKv` tool result. */
export function needsToolResult(bubble: BubbleRecord): boolean {
  const tool = bubble.tool;
  return (
    tool?.status === ToolStatus.Completed &&
    (tool.name === EDIT_TOOL || tool.name === SUBAGENT_TOOL)
  );
}

/**
 * The events one bubble makes: a token count if Cursor recorded one, and the
 * outcome of a tool call once it has finished. `result` is the `agentKv`
 * tool result joined on the tool call ID, if it was found.
 */
export function bubbleObservations(
  bubbleId: string,
  bubble: BubbleRecord,
  ref: SessionRef,
  composer: ComposerRecord | undefined,
  result: ToolResult | undefined,
): Observation[] {
  if (bubble.createdAt === undefined) return [];
  const shared = {
    ...base(ref, composer),
    occurredAt: bubble.createdAt,
    sourceKey: [ref.composerId, bubbleId],
  };
  const out: Observation[] = [];
  if (bubble.tokens !== undefined) {
    out.push({
      ...shared,
      type: EventType.TokenUsage,
      msg: 'token usage',
      data: {
        generation: {
          id: bubbleId,
          ...(composer?.loopCount !== undefined && { loop_count: composer.loopCount }),
          status: GenerationStatus.Completed,
        },
        tokens: bubble.tokens,
      },
    });
  }
  if (bubble.tool !== undefined) {
    const outcome = toolOutcome(bubble.tool, result);
    if (outcome !== undefined) out.push({ ...shared, ...outcome });
  }
  return out;
}

function toolOutcome(
  tool: ToolCall,
  result: ToolResult | undefined,
): Pick<Observation, 'type' | 'msg' | 'data' | 'edit'> | undefined {
  const name = tool.name ?? UNKNOWN;
  if (tool.status === ToolStatus.Error) {
    // Cursor keeps the reason as error text, which is never read. So no
    // failure_type and no is_interrupt: missing means not recorded.
    return { type: EventType.ToolFailed, msg: 'tool failed', data: { tool: { name } } };
  }
  // `loading`, or a status this adapter does not know: the call has no outcome yet.
  if (tool.status !== ToolStatus.Completed) return undefined;

  if (tool.subagent !== undefined) {
    const { type, model, status } = tool.subagent;
    const ran = result?.durationMs !== undefined && status !== undefined;
    return {
      type: EventType.AgentInvoked,
      msg: 'agent invoked',
      data: {
        artifact: { name: type ?? UNKNOWN, type: ArtifactKind.Agent, resolved: type !== undefined },
        invocation: { source: InvocationSource.Tool },
        tool: { name },
        ...(ran && {
          subagent: { duration_ms: result.durationMs, model: model ?? null, status },
        }),
      },
    };
  }

  const edit = {
    ...(result?.linesAdded !== undefined && { lines_added: result.linesAdded }),
    ...(result?.linesRemoved !== undefined && { lines_removed: result.linesRemoved }),
  };
  return {
    type: EventType.PostToolUse,
    msg: 'tool used',
    data: { artifacts: [], tool: { name } },
    ...(tool.name === EDIT_TOOL && Object.keys(edit).length > 0 && { edit }),
  };
}
