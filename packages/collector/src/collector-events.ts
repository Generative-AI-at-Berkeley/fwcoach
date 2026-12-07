import { release } from 'node:os';

import {
  COLLECTOR_IDE,
  type DaemonHeartbeatData,
  eventId,
  type EventRejectedData,
  EventType,
  PipelineIde,
  SCHEMA_NAME,
  SCHEMA_VERSION,
  TelemetryEvent,
} from '@fwcoach/contracts';

type CollectorEventData =
  | { type: typeof EventType.DaemonHeartbeat; data: DaemonHeartbeatData }
  | { type: typeof EventType.EventRejected; data: EventRejectedData };

type CollectorEventInput = CollectorEventData & {
  /** Stable facts that identify this event, so a rebuilt copy gets the same ID. */
  idParts: readonly (string | number)[];
  msg: string;
  occurredAt: Date;
  deviceId: string;
  agentVersion: string;
};

/**
 * An event about the collector itself, with the same envelope the normalizer
 * gives harness events. Until Freshworks accepts `fwcoach` as a `source.ide`,
 * these go out as `claude-code` with the real source in `ext.fwcoach`
 * (docs/contracts/proposed-fields.md).
 */
export function collectorEvent(input: CollectorEventInput): TelemetryEvent {
  const occurredAt = input.occurredAt.toISOString();
  return TelemetryEvent.parse({
    schema: SCHEMA_NAME,
    schema_version: SCHEMA_VERSION,
    event_id: eventId(COLLECTOR_IDE, input.type, ...input.idParts),
    event_type: input.type,
    occurred_at: occurredAt,
    sent_at: occurredAt,
    msg: input.msg,
    source: {
      ide: PipelineIde.ClaudeCode,
      ide_version: null,
      surface: null,
      hook_version: null,
      agent_version: input.agentVersion,
    },
    device: {
      device_id: input.deviceId,
      machine_id: null,
      os: process.platform,
      os_version: release(),
    },
    session: { session_id: null, conversation_id: null, prompt_id: null, source: null },
    model: { name: null, id: null, resolved: null, session: null },
    repo: { name: null },
    pdlc: { active: false },
    data: input.data,
    ext: { fwcoach: { source_ide: COLLECTOR_IDE } },
  });
}
