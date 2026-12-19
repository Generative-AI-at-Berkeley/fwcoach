import { readFileSync } from 'node:fs';

import { encodeBatch, EventType, Harness, PipelineIde, TelemetryEvent } from '@fwcoach/contracts';
import { describe, expect, it } from 'vitest';

import type { SyntheticPerson } from './org.js';
import { generateDay, SKILL_SOME_LACK, SYNTHETIC_MODELS, SYNTHETIC_SKILLS } from './traffic.js';

const person = (n: number): SyntheticPerson => ({
  employeeId: `E${String(n).padStart(4, '0')}`,
  ssoSubject: null,
  workEmail: `engineer${String(n)}@example.com`,
  displayName: `Synthetic Engineer ${String(n)}`,
  departmentId: `D${String(n % 3)}`,
  managerId: null,
  effectiveFrom: new Date('2026-01-01T00:00:00Z'),
});
const people = [1, 2, 3, 4, 5].map(person);
const day = '2026-12-01';

const all = (seed = 7) => generateDay(people, day, seed).devices.flatMap((d) => d.events);
/** ingest-mock's default bodyLimit in services/ingest-mock/src/app.ts. */
const INGEST_BODY_LIMIT = 5 * 1024 * 1024;
const bodyBytes = (events: TelemetryEvent[]) =>
  Buffer.byteLength(JSON.stringify(encodeBatch(events, { agentVersion: '0.1.0' })));
const harnessOf = (e: TelemetryEvent) => e.ext.fwcoach?.harness ?? e.source.ide;
/** Every key under `value` whose name starts with "token", as a dotted path. */
const tokenKeys = (value: unknown, path: string): string[] =>
  typeof value === 'object' && value !== null
    ? Object.entries(value).flatMap(([key, child]) => [
        ...(key.startsWith('token') ? [`${path}.${key}`] : []),
        ...tokenKeys(child, `${path}.${key}`),
      ])
    : [];

describe('generateDay', () => {
  it('is the same for the same seed and differs for another', () => {
    expect(generateDay(people, day, 7)).toEqual(generateDay(people, day, 7));
    expect(all(7).map((e) => e.occurred_at)).not.toEqual(all(8).map((e) => e.occurred_at));
  });

  it('gives each person one device, even one listed twice after a reorg', () => {
    const moved = { ...person(1), managerId: 'E0002', effectiveFrom: new Date('2026-06-01Z') };
    const { devices } = generateDay([...people, moved], day, 7);
    expect(devices.map((d) => d.employeeId)).toEqual(['E0001', 'E0002', 'E0003', 'E0004', 'E0005']);
  });

  it('emits only events the schema accepts, all on that day', () => {
    for (const event of all()) {
      expect(TelemetryEvent.safeParse(event).error?.issues ?? []).toEqual([]);
      expect(event.occurred_at.startsWith(day)).toBe(true);
    }
  });

  it('covers every harness, subagent runs and Kiro credits', () => {
    const events = all();
    const harnesses = new Set(events.map((e) => e.ext.fwcoach?.harness ?? e.source.ide));
    expect([...harnesses].sort()).toEqual(Object.values(Harness).sort());
    expect(events.some((e) => e.ext.fwcoach?.is_subagent === true)).toBe(true);
    expect(events.some((e) => e.ext.fwcoach?.credits !== undefined)).toBe(true);
  });

  it('repeats only the two retried events, every other event has its own ID', () => {
    const { devices, oversized } = generateDay(people, day, 7);
    const [first, ...rest] = devices;
    expect(first!.events.slice(-2)).toEqual(first!.events.slice(0, 2));
    const ids = [
      ...first!.events.slice(0, -2),
      ...rest.flatMap((d) => d.events),
      ...oversized!.events,
    ].map((e) => e.event_id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('keeps every device batch under the ingest body limit and sends the oversized event alone', () => {
    const { devices, oversized } = generateDay(people, day, 7);
    for (const device of devices) expect(bodyBytes(device.events)).toBeLessThan(INGEST_BODY_LIMIT);
    expect(oversized?.events).toHaveLength(1);
    expect(oversized?.token).toBe(devices[0]?.token);
    expect(bodyBytes(oversized?.events ?? [])).toBeGreaterThan(INGEST_BODY_LIMIT);
  });

  it('derives the device ID from the token the way ingest-mock does', () => {
    const [device] = generateDay([person(1)], day, 7).devices;
    // "dev_" + the first 16 hex of sha256("synthetic-token-E0001"), from shasum.
    // authenticate() in services/ingest-mock/src/app.ts derives it the same way.
    expect(device).toMatchObject({
      token: 'synthetic-token-E0001',
      deviceId: 'dev_9f845e839995604c',
    });
  });

  it('sends no hook version and names each harness the way the pipeline can', () => {
    const ide = {
      [Harness.ClaudeCode]: PipelineIde.ClaudeCode,
      [Harness.Cursor]: PipelineIde.Cursor,
      [Harness.CursorAgent]: PipelineIde.Cursor,
      [Harness.Kiro]: Harness.Kiro,
    };
    for (const event of all()) {
      expect(event.source.hook_version).toBeNull();
      expect(event.source.ide).toBe(ide[harnessOf(event) as Harness]);
    }
  });

  it('marks agent_invoked and the work inside that run with one subagent ID', () => {
    const events = all();
    const invoked = events.filter((e) => e.event_type === EventType.AgentInvoked);
    expect(invoked.length).toBeGreaterThan(0);
    for (const event of invoked) {
      const run = events.filter(
        (e) =>
          e.ext.fwcoach?.is_subagent === true &&
          e.ext.fwcoach.subagent_id === event.ext.fwcoach?.subagent_id,
      );
      expect(run.map((e) => e.event_type)).toEqual([EventType.AgentInvoked, EventType.PostToolUse]);
    }
  });

  it('records token usage under model IDs the price book has', () => {
    const seed = JSON.parse(
      readFileSync(new URL('../../../db/seeds/price_book.json', import.meta.url), 'utf8'),
    ) as { tokenPrices: { model: string }[] };
    const priced = new Set(seed.tokenPrices.map((p) => p.model));
    for (const model of SYNTHETIC_MODELS) expect(priced.has(model)).toBe(true);
    const usage = all().filter((e) => e.event_type === EventType.TokenUsage);
    for (const event of usage) {
      expect(SYNTHETIC_MODELS).toContain(event.model.name);
      expect(event.model.resolved).toBeNull();
    }
  });

  it('invokes skills the inventory lists and leaves one installed but unused', () => {
    const events = all();
    const installed = events
      .filter((e) => e.event_type === EventType.InventorySnapshot)
      .flatMap((e) => e.ext.fwcoach?.skills ?? [])
      .map((s) => s.id);
    expect(new Set(installed)).toEqual(new Set(SYNTHETIC_SKILLS.map((s) => s.id)));
    const invoked = new Set(
      events
        .filter((e) => e.event_type === EventType.CommandInvoked)
        .map((e) => e.data as { artifact: { name: string; type: string } })
        .filter((d) => d.artifact.type === 'skills')
        .map((d) => d.artifact.name),
    );
    expect([...invoked].sort()).toEqual(
      SYNTHETIC_SKILLS.slice(0, -1)
        .map((s) => s.id)
        .sort(),
    );
  });

  it('counts one loop per generation, never zero', () => {
    const usage = all().filter((e) => e.event_type === EventType.TokenUsage);
    expect(usage.length).toBeGreaterThan(0);
    for (const event of usage) {
      expect(event.data.generation.loop_count).toBe(1);
    }
  });

  it('sends no token field from Kiro except the empty token_usage tokens', () => {
    const kiro = all().filter((e) => harnessOf(e) === Harness.Kiro);
    const found = new Set(kiro.flatMap((e) => tokenKeys(e.data, e.event_type)));
    expect([...found]).toEqual([`${EventType.TokenUsage}.tokens`]);
  });

  it('sends Kiro token usage with credits and no token counts, never zeros', () => {
    const kiro = all().filter(
      (e) => e.event_type === EventType.TokenUsage && e.ext.fwcoach?.harness === Harness.Kiro,
    );
    expect(kiro.length).toBeGreaterThan(0);
    for (const event of kiro) {
      expect((event.data as { tokens: unknown }).tokens).toEqual({});
      expect(event.ext.fwcoach?.credits).toBeDefined();
    }
  });

  describe('gives the practice rules and suggested skills something to find', () => {
    const crowd = Array.from({ length: 10 }, (_, i) => person(i + 1));
    const devices = generateDay(crowd, day, 7).devices;
    const sessions = devices.flatMap((d) => {
      const bySession = new Map<string, TelemetryEvent[]>();
      for (const e of d.events) {
        const id = e.session.session_id ?? '';
        bySession.set(id, [...(bySession.get(id) ?? []), e]);
      }
      return [...bySession.values()].map((events) =>
        [...events].sort((a, b) => a.occurred_at.localeCompare(b.occurred_at)),
      );
    });
    const span = (events: TelemetryEvent[]) =>
      Date.parse(events.at(-1)!.occurred_at) - Date.parse(events[0]!.occurred_at);
    const count = (events: TelemetryEvent[], type: EventType) =>
      events.filter((e) => e.event_type === type).length;

    it('has a session that ends inside a minute with no tool calls', () => {
      const empty = sessions.filter(
        (s) =>
          s[0]?.event_type === EventType.SessionStart &&
          s.at(-1)?.event_type === EventType.SessionEnd &&
          count(s, EventType.PostToolUse) === 0 &&
          span(s) < 60_000,
      );
      expect(empty.length).toBeGreaterThan(0);
    });

    it('has a session with five failures of one tool in a row', () => {
      const streak = sessions.filter((s) => {
        const tools = s.filter(
          (e) => e.event_type === EventType.ToolFailed || e.event_type === EventType.PostToolUse,
        );
        return tools.some((_, i) => {
          const run = tools.slice(i, i + 5);
          return (
            run.length === 5 &&
            run.every(
              (e) =>
                e.event_type === EventType.ToolFailed &&
                JSON.stringify(e.data) === JSON.stringify(run[0]!.data),
            )
          );
        });
      });
      expect(streak.length).toBeGreaterThan(0);
    });

    it('has a session past 200 tool calls, still under the body limit', () => {
      expect(sessions.some((s) => count(s, EventType.PostToolUse) > 200)).toBe(true);
      for (const device of devices)
        expect(bodyBytes(device.events)).toBeLessThan(INGEST_BODY_LIMIT);
    });

    it('has a subagent run with no parent, flagged as an orphan and given no parent', () => {
      const orphans = sessions.filter((s) => s.every((e) => e.ext.fwcoach?.orphan === true));
      expect(orphans.length).toBeGreaterThan(0);
      for (const s of orphans) {
        expect(new Set(s.map((e) => e.ext.fwcoach?.subagent_id)).size).toBe(1);
        for (const e of s) {
          expect(e.ext.fwcoach?.is_subagent).toBe(true);
          expect(e.ext.fwcoach?.parent_session_id).toBeUndefined();
        }
      }
      // Only the orphan session carries the flag.
      const flagged = sessions.flat().filter((e) => e.ext.fwcoach?.orphan === true);
      expect(flagged.length).toBe(orphans.flat().length);
    });

    it('varies who has a practice session from day to day, so the practice trends move', () => {
      const team = Array.from({ length: 28 }, (_, i) => person(i + 1));
      const fortnight = Array.from(
        { length: 14 },
        (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`,
      );
      // Practice sessions start at 20:00 UTC or later. Regular ones end well before.
      const practiced = (d: string) =>
        generateDay(team, d, 7)
          .devices.filter((device) =>
            device.events.some((e) => new Date(e.occurred_at).getUTCHours() >= 20),
          )
          .map((device) => device.employeeId)
          .join(',');
      const byDay = fortnight.map(practiced);
      expect(new Set(byDay.map((who) => who.split(',').length)).size).toBeGreaterThan(2);
      expect(new Set(byDay).size).toBeGreaterThan(7);
    });

    it('leaves a skill others use off some inventories, and those people never invoke it', () => {
      const installs = (events: TelemetryEvent[]) =>
        events
          .filter((e) => e.event_type === EventType.InventorySnapshot)
          .flatMap((e) => e.ext.fwcoach?.skills ?? [])
          .map((s) => s.id);
      const invokes = (events: TelemetryEvent[]) =>
        events
          .filter((e) => e.event_type === EventType.CommandInvoked)
          .map((e) => (e.data as { artifact?: { name?: string } }).artifact?.name);
      const without = devices.filter((d) => !installs(d.events).includes(SKILL_SOME_LACK.id));
      expect(without.length).toBeGreaterThan(0);
      for (const d of without) expect(invokes(d.events)).not.toContain(SKILL_SOME_LACK.id);
      const using = devices.filter((d) => invokes(d.events).includes(SKILL_SOME_LACK.id));
      expect(using.length).toBeGreaterThanOrEqual(3);
    });
  });
});
