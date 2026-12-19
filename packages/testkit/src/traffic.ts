import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import {
  type AgentInvokedData,
  EventType,
  eventId,
  Harness,
  type InventorySkill,
  PipelineIde,
  SkillScope,
  TelemetryEvent,
} from '@fwcoach/contracts';

import type { SyntheticPerson } from './org.js';

/** What one synthetic device uploads, under its own credential. */
export interface DeviceTraffic {
  employeeId: string;
  deviceId: string;
  /**
   * The device's registration credential. The demo registers with it through
   * ingest-mock's device flow and uploads with the credential it gets back.
   */
  token: string;
  events: TelemetryEvent[];
}

/** A synthetic day: what each device uploads, plus the one event no batch can carry. */
export interface DayTraffic {
  devices: DeviceTraffic[];
  /**
   * One event over the body limit, under the first device's credential. Sent
   * on its own, ingest answers 413. Inside a device's batch it would take
   * that device's other events down with it. Null when there are no people.
   */
  oversized: DeviceTraffic | null;
}

/** Over ingest-mock's 5 MiB body limit even alone, so it must become event_rejected. */
export const OVERSIZED_BYTES = 6 * 1024 * 1024;

const HARNESSES = [Harness.ClaudeCode, Harness.Cursor, Harness.CursorAgent, Harness.Kiro] as const;

/**
 * What the collector's normalizer puts in `source`: no hook version, since it
 * reads files rather than running as a hook, and the version each harness
 * reports, from docs/formats. Cursor Agent travels as cursor because the
 * pipeline cannot name it yet (docs/contracts/proposed-fields.md). Kiro has
 * no fallback.
 */
const SOURCES: Record<Harness, TelemetryEvent['source']> = {
  [Harness.ClaudeCode]: source(PipelineIde.ClaudeCode, '2.1.336'),
  [Harness.Cursor]: source(PipelineIde.Cursor, '3.17.21'),
  [Harness.CursorAgent]: source(PipelineIde.Cursor, null),
  [Harness.Kiro]: source(Harness.Kiro, '1.6.8'),
};

/**
 * Model IDs from db/seeds/price_book.json, so the rollup can price the
 * synthetic token usage. A model the price book does not know stays unpriced.
 */
export const SYNTHETIC_MODELS = [
  'claude-opus-4-8',
  'claude-sonnet-4-6',
  'claude-haiku-4-5',
] as const;

const SYNTHETIC_PLUGIN = 'synthetic-plugin';
/**
 * The skills every inventory snapshot lists. The last one is never invoked, so
 * skill adoption shows an installed skill nobody uses next to the used ones.
 */
export const SYNTHETIC_SKILLS: readonly InventorySkill[] = [
  'review',
  'test-plan',
  'release-notes',
  'migrate',
].map((name) => ({
  id: `${SYNTHETIC_PLUGIN}:${name}`,
  name,
  scope: SkillScope.Plugin,
  plugin: SYNTHETIC_PLUGIN,
  content_hash: createHash('sha256').update(`synthetic-skill-${name}`).digest('hex'),
  modified_at: '2026-01-01T00:00:00.000Z',
}));
const INVOKED_SKILLS = SYNTHETIC_SKILLS.slice(0, -1);
/**
 * Every fourth person has not installed this one, and never invokes it, while
 * the rest of the department uses it. That is what the engineer view's
 * suggested skills look for.
 */
export const SKILL_SOME_LACK = INVOKED_SKILLS[0]!;
const lacksSkill = (personIndex: number) => personIndex % 4 === 3;

/**
 * Sessions added to some people's day so each practice rule has something to
 * find (services/api/src/jobs/practice-rollup.ts): one that ends with no tool
 * calls, one with five failures of the same tool in a row, one past 200
 * tool calls, and a subagent run whose parent is missing.
 */
export const PracticeSession = {
  Empty: 'empty',
  FailureStreak: 'failure-streak',
  Long: 'long',
  Orphan: 'orphan',
} as const;
export type PracticeSession = (typeof PracticeSession)[keyof typeof PracticeSession];

/** People prone to each practice session. Most of a rule's findings come from them. */
const HABIT: Record<PracticeSession, (personIndex: number) => boolean> = {
  [PracticeSession.Empty]: (i) => i % 6 === 1,
  [PracticeSession.FailureStreak]: (i) => i % 6 === 4,
  [PracticeSession.Long]: (i) => i % 10 === 7,
  [PracticeSession.Orphan]: (i) => i % 8 === 5,
};
/** How often a prone person has the session on a given day, and how often anyone else does. */
const HABIT_RATE = 0.6;
const STRAY_RATE = 0.03;

/** A uniform draw in [0, 1) from stable facts. It leaves the day's random() stream alone. */
function draw(...parts: readonly (string | number)[]): number {
  return Number.parseInt(eventId('synthetic-practice-draw', ...parts).slice(0, 8), 16) / 2 ** 32;
}

/**
 * Each person's practice sessions for the day, in PracticeSession order.
 * Who has one varies by day, so the practice trends move like real data
 * instead of the same people tripping the same rules every day. One prone
 * person, picked by the day, always has it, so every rule finds something.
 */
function practiceSessions(employees: readonly string[], day: string): PracticeSession[][] {
  const plan = employees.map((): PracticeSession[] => []);
  for (const kind of Object.values(PracticeSession)) {
    const prone = employees.flatMap((_, i) => (HABIT[kind](i) ? [i] : []));
    const anchor = prone[Math.floor(draw(day, kind) * prone.length)];
    employees.forEach((employeeId, i) => {
      const rate = HABIT[kind](i) ? HABIT_RATE : STRAY_RATE;
      if (i === anchor || draw(employeeId, day, kind) < rate) plan[i]?.push(kind);
    });
  }
  return plan;
}

/** Event templates for each practice session, between its sessionStart and sessionEnd. */
const PRACTICE_BODY: Record<PracticeSession, { template: EventType; count: number }> = {
  [PracticeSession.Empty]: { template: EventType.SessionStart, count: 0 },
  [PracticeSession.FailureStreak]: { template: EventType.ToolFailed, count: 5 },
  [PracticeSession.Long]: { template: EventType.PostToolUse, count: 201 },
  [PracticeSession.Orphan]: { template: EventType.PostToolUse, count: 3 },
};
/** The collector's ArtifactKind.Skill: the `type` of a skill invocation. */
const SKILL_ARTIFACT_TYPE = 'skills';

const require = createRequire(import.meta.url);
const fixture = (name: EventType): TelemetryEvent =>
  TelemetryEvent.parse(
    JSON.parse(
      readFileSync(require.resolve(`@fwcoach/contracts/fixtures/v2/${name}.json`), 'utf8'),
    ),
  );

/**
 * A synthetic day of collector traffic for the given people: sessions across
 * all harnesses, some subagent runs, token usage, Kiro credits, skill
 * invocations, plus a few duplicates and one oversized event kept apart from
 * the batches, so ingestion's idempotency and rejection paths are exercised.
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
): DayTraffic {
  const random = mulberry32(seed);
  const midnight = Date.parse(`${day}T00:00:00Z`);
  // A person who moved in a reorg has two records but one laptop.
  const employees = [...new Set(people.map((p) => p.employeeId))].sort();
  const practice = practiceSessions(employees, day);

  const devices = employees.map((employeeId, personIndex): DeviceTraffic => {
    const token = `synthetic-token-${employeeId}`;
    const deviceId = `dev_${createHash('sha256').update(token).digest('hex').slice(0, 16)}`;
    const events: TelemetryEvent[] = [];
    const event = (
      harness: Harness,
      sessionId: string,
      at: number,
      template: EventType,
      ext: Record<string, unknown> = {},
      data: Record<string, unknown> = {},
      model?: TelemetryEvent['model'],
    ) => {
      const base = fixture(template);
      events.push(
        TelemetryEvent.parse({
          ...base,
          ...(model && { model }),
          data: { ...base.data, ...data },
          event_id: eventId('synthetic', harness, sessionId, events.length, base.event_type),
          occurred_at: new Date(at).toISOString(),
          sent_at: new Date(at + 300_000).toISOString(),
          source: SOURCES[harness],
          device: { device_id: deviceId, machine_id: null, os: 'darwin', os_version: '25.0.0' },
          session: { ...base.session, session_id: sessionId, conversation_id: sessionId },
          ext: { fwcoach: { ...harnessExt(harness), ...ext } },
        }),
      );
    };
    const inventory = lacksSkill(personIndex)
      ? SYNTHETIC_SKILLS.filter((skill) => skill !== SKILL_SOME_LACK)
      : SYNTHETIC_SKILLS;
    const invocable = INVOKED_SKILLS.filter((skill) => inventory.includes(skill));
    const sessions = 1 + Math.floor(random() * 3);
    for (let s = 0; s < sessions; s++) {
      // Rotating by person index puts every harness in the day once there are four people.
      const harness = HARNESSES[(personIndex + s) % HARNESSES.length] ?? Harness.ClaudeCode;
      const sessionId = eventId('synthetic-session', employeeId, day, s);
      let at = midnight + (8 + s * 3) * 3_600_000 + Math.floor(random() * 3_600_000);
      const emit = (
        template: EventType,
        ext: Record<string, unknown> = {},
        data: Record<string, unknown> = {},
        model?: TelemetryEvent['model'],
      ) => {
        at += 30_000 + Math.floor(random() * 300_000);
        event(harness, sessionId, at, template, ext, data, model);
      };

      emit(EventType.SessionStart);
      if (s === 0) emit(EventType.InventorySnapshot, { skills: inventory });
      emit(EventType.PostToolUse);
      emit(EventType.CommandInvoked);
      // Indexed, not drawn from random(), so adding it left the rest of the day as it was.
      const skill = invocable[(personIndex + s) % invocable.length]!;
      emit(
        EventType.CommandInvoked,
        {},
        {
          artifact: {
            name: skill.id,
            type: SKILL_ARTIFACT_TYPE,
            resolved: true,
            plugin: skill.plugin,
          },
        },
      );
      if (random() < 0.5) emit(EventType.ToolFailed);
      if (harness === Harness.ClaudeCode || harness === Harness.Kiro) {
        const run = { is_subagent: true, subagent_id: eventId('synthetic-subagent', sessionId) };
        emit(EventType.AgentInvoked, run, harness === Harness.Kiro ? kiroSubagent() : {});
        emit(EventType.PostToolUse, run);
      }
      // Claude Code records one loop per generation (docs/formats/claude-code.md).
      const modelId = SYNTHETIC_MODELS[(personIndex + s) % SYNTHETIC_MODELS.length]!;
      // What the collector's adapters record: the name, nothing resolved yet.
      const model = { id: null, name: modelId, resolved: null, session: null };
      const generation = {
        id: eventId('synthetic-generation', sessionId),
        loop_count: 1,
        status: 'completed',
      };
      if (harness === Harness.Kiro) {
        // Kiro reports credits, not tokens. The schema requires data.tokens,
        // so it is empty: every token class is left out, never zero.
        emit(
          EventType.TokenUsage,
          {
            credits: {
              amount: Math.round(random() * 400) / 100,
              unit: 'credit',
              source: 'synthetic',
              spent_at: new Date(at).toISOString(),
            },
          },
          { generation, tokens: {} },
          model,
        );
      } else {
        emit(EventType.TokenUsage, {}, { generation }, model);
      }
      emit(EventType.SessionEnd);
    }
    // After the regular sessions, evenly spaced and without random(), so the
    // rest of the day stays as it was.
    (practice[personIndex] ?? []).forEach((kind, k) => {
      const harness = HARNESSES[personIndex % HARNESSES.length] ?? Harness.ClaudeCode;
      const sessionId = eventId('synthetic-session', employeeId, day, sessions + k);
      const start = midnight + (20 + k) * 3_600_000;
      const { template, count } = PRACTICE_BODY[kind];
      // A subagent run whose parent is gone is its own session. It carries the
      // orphan flag and no parent_session_id, never a guessed parent (ADR 0003).
      const ext =
        kind === PracticeSession.Orphan
          ? {
              is_subagent: true,
              subagent_id: eventId('synthetic-orphan-subagent', sessionId),
              orphan: true,
            }
          : {};
      event(harness, sessionId, start, EventType.SessionStart, ext);
      for (let i = 1; i <= count; i++) event(harness, sessionId, start + i * 10_000, template, ext);
      // An empty session ends inside a minute. The others run longer than that.
      event(harness, sessionId, start + (count + 2) * 10_000, EventType.SessionEnd, ext);
    });
    return { employeeId, deviceId, token, events };
  });

  const first = devices[0];
  if (first === undefined) return { devices, oversized: null };
  // Retries resend the same events. Ingest must store each once.
  first.events.push(...first.events.slice(0, 2));
  // Every session starts with sessionStart, so the first device has an event.
  const big = first.events[0]!;
  const oversized = {
    ...first,
    events: [
      {
        ...big,
        event_id: eventId('synthetic-oversized', first.deviceId, day),
        ext: { ...big.ext, synthetic_padding: 'x'.repeat(OVERSIZED_BYTES) },
      },
    ],
  };
  return { devices, oversized };
}

function source(ide: string, ideVersion: string | null): TelemetryEvent['source'] {
  return {
    ide,
    ide_version: ideVersion,
    surface: null,
    hook_version: null,
    agent_version: '0.1.0',
  };
}

/** The fixture's subagent block without `tokens`: Kiro records credits, not tokens. */
function kiroSubagent(): Record<string, unknown> {
  const data = fixture(EventType.AgentInvoked).data as AgentInvokedData;
  const { tokens: _tokens, ...subagent } = data.subagent!;
  return { subagent };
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
