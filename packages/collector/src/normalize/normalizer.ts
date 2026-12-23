import { release } from 'node:os';

import {
  eventId,
  Harness,
  PipelineIde,
  SCHEMA_NAME,
  SCHEMA_VERSION,
  TelemetryEvent,
} from '@fwcoach/contracts';

import type { Observation } from '../adapters/types.js';

export interface NormalizeContext {
  harness: Harness;
  harnessVersion: string | null;
  agentVersion: string;
  deviceId: string;
  /** Set by the uploader at send time. Normalizing uses a placeholder. */
  sentAt?: string;
  /** Defaults to this machine. Tests pin them so golden files do not depend on the host. */
  os?: string;
  osVersion?: string;
}

const pipelineIdes = new Set<string>(Object.values(PipelineIde));

/**
 * An observation that does not make a valid event. The message names the
 * event type and the failing paths, never the values: a value may be the
 * content we are refusing to send.
 */
export class NormalizeError extends Error {
  override readonly name = 'NormalizeError';
  constructor(
    readonly eventType: string,
    readonly paths: readonly string[],
  ) {
    super(
      `Observation for ${eventType} is not a valid event. Fix the adapter mapping at: ${paths.join(', ')}`,
    );
  }
}

/**
 * Observation -> v2 event. The one place shared blocks are filled, so every
 * adapter produces identical shapes (AG-2 owns this file).
 *
 * Harnesses the pipeline does not accept yet keep their real name in
 * `ext.fwcoach.harness`. Cursor Agent goes out as `cursor`. Kiro has no
 * accepted equivalent, so it goes out as `kiro`, which the real pipeline may
 * reject until the AG-4 field proposal is accepted. The mock accepts it.
 * TODO(AG-4): drop the fallback once Freshworks accepts kiro and cursor-agent.
 */
export function normalize(obs: Observation, ctx: NormalizeContext): TelemetryEvent {
  const ide = pipelineIdes.has(ctx.harness)
    ? ctx.harness
    : ctx.harness === Harness.CursorAgent
      ? Harness.Cursor
      : ctx.harness;

  const fwcoach = {
    ...(ide !== ctx.harness && { harness: ctx.harness }),
    ...(obs.subagent && {
      is_subagent: true,
      subagent_id: obs.subagent.subagentId,
      // Never a guessed parent: an orphan carries the flag instead (ADR 0003).
      ...(obs.subagent.orphan === true
        ? { orphan: true }
        : { parent_session_id: obs.subagent.parentSessionId }),
    }),
    ...(obs.credits && { credits: obs.credits }),
    ...(obs.edit && { edit: obs.edit }),
    ...(obs.skills && { skills: obs.skills }),
    ...(obs.completeSkillScopes && { complete_skill_scopes: obs.completeSkillScopes }),
    ...(obs.sessionKind && { session_kind: obs.sessionKind }),
    ...(obs.denial && { denial: obs.denial }),
    ...(obs.apiProvider !== undefined && { api_provider: obs.apiProvider }),
    ...(obs.abortedMidStream !== undefined && { aborted_mid_stream: obs.abortedMidStream }),
  };

  // Parse rather than cast: an adapter bug should fail here, on the machine,
  // with a clear message, not as a rejected record on the server.
  const parsed = TelemetryEvent.safeParse({
    schema: SCHEMA_NAME,
    schema_version: SCHEMA_VERSION,
    event_id: eventId(ctx.harness, obs.type, ...obs.sourceKey),
    event_type: obs.type,
    occurred_at: obs.occurredAt,
    sent_at: ctx.sentAt ?? obs.occurredAt,
    msg: obs.msg,
    source: {
      ide,
      ide_version: obs.harnessVersion ?? ctx.harnessVersion,
      surface: null,
      hook_version: null,
      agent_version: ctx.agentVersion,
    },
    device: {
      device_id: ctx.deviceId,
      machine_id: null,
      os: ctx.os ?? process.platform,
      os_version: ctx.osVersion ?? release(),
    },
    session: {
      session_id: obs.session.sessionId,
      conversation_id: obs.session.conversationId ?? null,
      prompt_id: obs.session.promptId ?? null,
      source: obs.session.source ?? null,
    },
    model: {
      name: obs.model?.name ?? null,
      id: obs.model?.id ?? null,
      resolved: null,
      session: null,
    },
    repo: { name: obs.repoName ?? null },
    pdlc: { active: false },
    data: obs.data,
    ext: Object.keys(fwcoach).length > 0 ? { fwcoach } : {},
  });
  if (parsed.success) return parsed.data;
  throw new NormalizeError(
    obs.type,
    parsed.error.issues.map((i) => `${['$', ...i.path.map(String)].join('.')} (${i.code})`),
  );
}
