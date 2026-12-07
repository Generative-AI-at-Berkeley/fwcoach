import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { eventId, Harness, PipelineIde, TelemetryEvent } from '@fwcoach/contracts';

import type { SyntheticPerson } from './org.js';

/** What one synthetic device uploads, under its own credential. */
export interface DeviceTraffic {
  employeeId: string;
  deviceId: string;
  /** Bearer token ingest-mock maps to this device and engineer. */
  token: string;
  events: TelemetryEvent[];
}

/** Over ingest-mock's 5 MiB body limit even alone, so it must become event_rejected. */
export const OVERSIZED_BYTES = 6 * 1024 * 1024;

const HARNESSES = [Harness.ClaudeCode, Harness.Cursor, Harness.CursorAgent, Harness.Kiro] as const;

const require = createRequire(import.meta.url);
const fixture = (name: string): TelemetryEvent =>
  TelemetryEvent.parse(
    JSON.parse(
      readFileSync(require.resolve(`@fwcoach/contracts/fixtures/v2/${name}.json`), 'utf8'),
    ),
  );

/**
 * A synthetic day of collector traffic for the given people: sessions across
 * all harnesses, some subagent runs, token usage, Kiro credits, skill
 * invocations, plus a few duplicates and one oversized event, so ingestion's
 * idempotency and rejection paths are exercised.
 *
 * Deterministic for a given seed. Event data comes from the contracts
 * fixtures, which are synthetic, so this traffic has exactly the shape the
 * schemas accept. Each person gets one device whose ID is what ingest-mock
 * derives from its token.
 */
export function generateDay(
  people: readonly SyntheticPerson[],
  day: string,
  seed: number,
): DeviceTraffic[] {
  const random = mulberry32(seed);
  const midnight = Date.parse(`${day}T00:00:00Z`);
  // A person who moved in a reorg has two records but one laptop.
  const employees = [...new Set(people.map((p) => p.employeeId))].sort();

  const traffic = employees.map((employeeId, personIndex): DeviceTraffic => {
    const token = `synthetic-token-${employeeId}`;
    const deviceId = `dev_${createHash('sha256').update(token).digest('hex').slice(0, 16)}`;
    const events: TelemetryEvent[] = [];
    const sessions = 1 + Math.floor(random() * 3);
    for (let s = 0; s < sessions; s++) {
      // Rotating by person index puts every harness in the day once there are four people.
      const harness = HARNESSES[(personIndex + s) % HARNESSES.length] ?? Harness.ClaudeCode;
      const sessionId = eventId('synthetic-session', employeeId, day, s);
      let at = midnight + (8 + s * 3) * 3_600_000 + Math.floor(random() * 3_600_000);
      const emit = (
        template: string,
        ext: Record<string, unknown> = {},
        data: Record<string, unknown> = {},
      ) => {
        at += 30_000 + Math.floor(random() * 300_000);
        const base = fixture(template);
        events.push(
          TelemetryEvent.parse({
            ...base,
            data: { ...base.data, ...data },
            event_id: eventId('synthetic', harness, sessionId, events.length, base.event_type),
            occurred_at: new Date(at).toISOString(),
            sent_at: new Date(at + 300_000).toISOString(),
            source: { ...base.source, ide: ideFor(harness), agent_version: '0.1.0' },
            device: { device_id: deviceId, machine_id: null, os: 'darwin', os_version: '25.0.0' },
            session: { ...base.session, session_id: sessionId, conversation_id: sessionId },
            ext: { fwcoach: { ...harnessExt(harness), ...ext } },
          }),
        );
      };

      emit('sessionStart');
      if (s === 0) emit('inventory_snapshot');
      emit('postToolUse');
      emit('command_invoked');
      if (random() < 0.5) emit('tool_failed');
      if (harness === Harness.ClaudeCode || harness === Harness.Kiro) {
        const subagentId = eventId('synthetic-subagent', sessionId);
        emit('agent_invoked');
        emit('postToolUse', { is_subagent: true, subagent_id: subagentId });
      }
      const generation = {
        id: eventId('synthetic-generation', sessionId),
        loop_count: 0,
        status: 'completed',
      };
      if (harness === Harness.Kiro) {
        // Kiro reports credits, not tokens, so its token classes are left out
        // (docs/contracts/proposed-fields.md), never zero.
        emit(
          'token_usage',
          {
            credits: {
              amount: Math.round(random() * 400) / 100,
              unit: 'credit',
              source: 'synthetic',
              spent_at: new Date(at).toISOString(),
            },
          },
          { generation, tokens: {} },
        );
      } else {
        emit('token_usage', {}, { generation });
      }
      emit('sessionEnd');
    }
    return { employeeId, deviceId, token, events };
  });

  const first = traffic[0];
  if (first !== undefined) {
    // Retries resend the same events. Ingest must store each once.
    first.events.push(...first.events.slice(0, 2));
    const big = first.events[0];
    if (big !== undefined) {
      first.events.push({
        ...big,
        event_id: eventId('synthetic-oversized', first.deviceId, day),
        ext: { ...big.ext, synthetic_padding: 'x'.repeat(OVERSIZED_BYTES) },
      });
    }
  }
  return traffic;
}

function ideFor(harness: Harness): string {
  // The pipeline cannot name cursor-agent yet, so it travels as cursor
  // (docs/contracts/proposed-fields.md). Kiro has no fallback.
  return harness === Harness.CursorAgent ? PipelineIde.Cursor : harness;
}

function harnessExt(harness: Harness): Record<string, unknown> {
  return harness === Harness.CursorAgent || harness === Harness.Kiro ? { harness } : {};
}

/** Small seeded PRNG, so a failing run reproduces from its seed. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
