import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { EventType, FIELD_ALLOWLIST, Harness, TelemetryEvent } from '@fwcoach/contracts';
import { describe, expect, it } from 'vitest';

import type { Observation } from '../adapters/types.js';
import { normalize } from '../normalize/normalizer.js';
import { applyPolicy, type ContentLevel } from './content-level.js';

const require = createRequire(import.meta.url);

function fixture(name: string): TelemetryEvent {
  const path = require.resolve(`@fwcoach/contracts/fixtures/v2/${name}.json`);
  return TelemetryEvent.parse(JSON.parse(readFileSync(path, 'utf8')));
}

function sent(event: TelemetryEvent, level: ContentLevel, knownNames?: ReadonlySet<string>) {
  const result = applyPolicy(event, level, knownNames);
  if (result.action !== 'send') throw new Error(`expected send, got drop: ${result.reason}`);
  return result.event;
}

const FIXTURES = [
  'agent_invoked',
  'artifact_first_seen',
  'command_invoked',
  'inventory_snapshot',
  'postToolUse',
  'sessionEnd',
  'sessionStart',
  'token_usage',
  'tool_failed',
];

// Expected `data` per fixture, written from ADR 0015, not from the tables.
// L0: no names. L1: tool names, catalog names only (none known here, so
// `custom`), failure category. Plugin, BU and version go only with a catalog name.
const EXPECTED_DATA: [string, ContentLevel, unknown][] = [
  [
    'agent_invoked',
    'L0',
    {
      artifact: { name: 'withheld', resolved: false, type: 'agents' },
      invocation: { source: 'tool' },
      subagent: {
        duration_ms: 4685,
        model: 'example-model',
        status: 'completed',
        tokens: 25979,
        tool_calls: 0,
      },
      tool: { name: 'withheld' },
    },
  ],
  [
    'agent_invoked',
    'L1',
    {
      artifact: { name: 'custom', resolved: false, type: 'agents' },
      invocation: { source: 'tool' },
      subagent: {
        duration_ms: 4685,
        model: 'example-model',
        status: 'completed',
        tokens: 25979,
        tool_calls: 0,
      },
      tool: { name: 'Agent' },
    },
  ],
  ['artifact_first_seen', 'L0', { artifact: { name: 'withheld', scope: 'user', type: 'rule' } }],
  ['artifact_first_seen', 'L1', { artifact: { name: 'custom', scope: 'user', type: 'rule' } }],
  [
    'command_invoked',
    'L0',
    {
      artifact: { name: 'withheld', resolved: true, type: 'commands' },
      invocation: { source: 'typed' },
    },
  ],
  [
    'command_invoked',
    'L1',
    {
      artifact: { name: 'custom', resolved: true, type: 'commands' },
      invocation: { source: 'typed' },
    },
  ],
  [
    'postToolUse',
    'L0',
    {
      artifacts: [
        { name: 'withheld', scope: 'repo', type: 'skill' },
        { name: 'withheld', type: 'skill' },
      ],
      tool: { duration_ms: 12, name: 'withheld' },
    },
  ],
  [
    'postToolUse',
    'L1',
    {
      artifacts: [
        { name: 'custom', scope: 'repo', type: 'skill' },
        { name: 'custom', type: 'skill' },
      ],
      tool: { duration_ms: 12, name: 'Read' },
    },
  ],
  ['tool_failed', 'L0', { tool: { duration_ms: 88.833, is_interrupt: false, name: 'withheld' } }],
  [
    'tool_failed',
    'L1',
    { tool: { duration_ms: 88.833, failure_type: 'error', is_interrupt: false, name: 'Shell' } },
  ],
];

// Types with no names in `data`: the same at both levels as in the fixture.
const UNCHANGED_DATA: [string, ContentLevel][] = [
  ['inventory_snapshot', 'L0'],
  ['inventory_snapshot', 'L1'],
  ['sessionEnd', 'L0'],
  ['sessionEnd', 'L1'],
  ['sessionStart', 'L0'],
  ['sessionStart', 'L1'],
  ['token_usage', 'L0'],
  ['token_usage', 'L1'],
];

const CREDITS_EXT = {
  fwcoach: {
    harness: 'kiro',
    is_subagent: true,
    subagent_id: 'sub-1',
    credits: {
      amount: 0.0668,
      unit: 'credit',
      source: 'kiro:messages.jsonl#usage_summary',
      spent_at: '2026-12-01T07:17:56.383Z',
    },
  },
};

const withCredits = () => ({ ...fixture('token_usage'), ext: CREDITS_EXT }) as TelemetryEvent;

const pdlcStage = () =>
  ({
    ...fixture('sessionStart'),
    event_type: 'pdlc_stage_started',
    pdlc: { active: true, stage: 'design-review' },
    data: { stage: 'design-review' },
  }) as TelemetryEvent;

const heartbeat = (data: Record<string, unknown>) =>
  ({ ...fixture('sessionStart'), event_type: 'daemon_heartbeat', data }) as TelemetryEvent;

const HEARTBEAT_DATA = {
  buffer: { events: 12, bytes: 4096, max_bytes: 52_428_800, evicted: 0 },
  dropped: 1,
  upload: { last_success_at: '2026-10-07T11:40:19.000Z', state: 'ok' },
  credential: { state: 'present', expires_at: '2026-10-08T11:40:19.000Z' },
};

describe('applyPolicy allowlist (ADR 0015)', () => {
  it.each(EXPECTED_DATA)('sends only the allowed %s data at %s', (name, level, data) => {
    expect(sent(fixture(name), level).data).toEqual(data);
  });

  it.each(UNCHANGED_DATA)('sends %s data unchanged at %s', (name, level) => {
    const event = fixture(name);
    expect(sent(event, level).data).toEqual(event.data);
  });

  it.each(['L0', 'L1'] as const)('never sends the repo name, at %s', (level) => {
    expect(sent(fixture('agent_invoked'), level).repo).toEqual({ name: null });
  });

  it.each(['L0', 'L1'] as const)(
    'replaces msg, which can carry a name, with the event type at %s',
    (level) => {
      expect(sent(fixture('agent_invoked'), level).msg).toBe('agent_invoked');
    },
  );

  it('keeps the shared blocks the pipeline needs', () => {
    const event = fixture('token_usage');
    const out = sent(event, 'L0');
    expect(out).toMatchObject({
      event_id: event.event_id,
      occurred_at: event.occurred_at,
      sent_at: event.sent_at,
      source: event.source,
      device: event.device,
      session: event.session,
      model: event.model,
      pdlc: { active: false },
      ext: {},
    });
  });

  it.each(FIXTURES.flatMap((name) => [[name, 'L0'] as const, [name, 'L1'] as const]))(
    'still sends a valid v2 event for %s at %s',
    (name, level) => {
      expect(() => TelemetryEvent.parse(sent(fixture(name), level))).not.toThrow();
    },
  );

  it('sends a catalog name, with its plugin, at L1', () => {
    const out = sent(fixture('command_invoked'), 'L1', new Set(['example-command']));
    expect(out.data).toMatchObject({
      artifact: { name: 'example-command', plugin: 'example-plugin' },
    });
  });

  it('withholds a catalog name at L0', () => {
    const out = sent(fixture('agent_invoked'), 'L0', new Set(['general-purpose']));
    expect(out.data).toMatchObject({ artifact: { name: 'withheld' } });
  });

  it('sends an unknown tool failure as other, never its text', () => {
    const event = fixture('tool_failed');
    const leaky = {
      ...event,
      data: { tool: { name: 'Shell', failure_type: 'ENOENT: no such file, open /etc/x' } },
    } as TelemetryEvent;
    expect(sent(leaky, 'L1').data).toEqual({ tool: { name: 'Shell', failure_type: 'other' } });
  });

  it('leaves a missing failure type out rather than calling it other', () => {
    const event = fixture('tool_failed');
    const bare = { ...event, data: { tool: { name: 'Bash' } } } as TelemetryEvent;
    expect(sent(bare, 'L1').data).toEqual({ tool: { name: 'Bash' } });
  });

  it('keeps credits and the subagent link in ext', () => {
    expect(sent(withCredits(), 'L0').ext).toEqual(CREDITS_EXT);
  });

  it('withholds text in an allowed field, sends the rest, and reports only the path', () => {
    const event = fixture('sessionEnd');
    const leaky = {
      ...event,
      model: { ...event.model, name: 'please summarise the merger memo' },
    } as TelemetryEvent;
    const result = applyPolicy(leaky, 'L1');
    expect(result).toMatchObject({
      action: 'send',
      event: { model: { name: 'withheld' }, data: event.data },
      withheld: ['model.name'],
    });
    expect(JSON.stringify(result)).not.toContain('merger');
  });

  it('withholds a path sent as a tool name', () => {
    const event = fixture('tool_failed');
    const leaky = {
      ...event,
      data: { tool: { name: '/Users/someone/bin/tool' } },
    } as TelemetryEvent;
    expect(sent(leaky, 'L1').data).toEqual({ tool: { name: 'withheld' } });
  });

  it('removes pdlc keys and data for the pdlc types until they have tables', () => {
    const out = sent(pdlcStage(), 'L1');
    expect([out.pdlc, out.data]).toEqual([{ active: true }, {}]);
  });
});

describe('applyPolicy daemon-written types', () => {
  it.each(['L0', 'L1'] as const)('sends heartbeat data in full at %s', (level) => {
    expect(sent(heartbeat(HEARTBEAT_DATA), level).data).toEqual(HEARTBEAT_DATA);
  });

  it.each([
    ['prompt text', 'user asked to refactor billing'],
    ['a path', '/Users/someone/app/main.ts'],
    ['file contents', 'const x = 1;\nexport default x;'],
  ])('withholds %s in a heartbeat field and sends the rest', (_what, leak) => {
    const out = sent(heartbeat({ ...HEARTBEAT_DATA, upload: { state: leak } }), 'L1');
    expect(out.data).toEqual({ ...HEARTBEAT_DATA, upload: { state: 'withheld' } });
  });

  it('removes a heartbeat key the table does not list', () => {
    expect(sent(heartbeat({ ...HEARTBEAT_DATA, command: 'ls' }), 'L1').data).toEqual(
      HEARTBEAT_DATA,
    );
  });
});

// Fuzz. A seeded PRNG keeps every run reproducible: a failure names its seed.
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MARKER = 'CANARY';

// What must never leave the machine: prompt-like text, three path styles, and
// multi-line file contents. Every one carries the marker.
const LEAKS = [
  `${MARKER} please refactor the billing service and keep it quiet`,
  `/Users/dev/${MARKER}/app/main.ts`,
  `~/${MARKER}/notes.md`,
  `C:\\work\\${MARKER}\\app.ts`,
  `import x from './a';\nconst ${MARKER} = 1;\nexport default x;\n`,
];

function pick<T>(rand: () => number, items: readonly T[]): T {
  return items[Math.floor(rand() * items.length)] as T;
}

function randomPayload(rand: () => number, depth: number): unknown {
  const kind = Math.floor(rand() * (depth > 1 ? 3 : 5));
  if (kind === 0) return pick(rand, LEAKS);
  if (kind === 1) return Math.floor(rand() * 1000);
  if (kind === 2) return rand() < 0.5;
  if (kind === 3) return [pick(rand, LEAKS), randomPayload(rand, depth + 1)];
  return { [`${MARKER}_k`]: randomPayload(rand, depth + 1), text: pick(rand, LEAKS) };
}

/** Adds a marker-named key with a random payload to every object, at every depth. */
function injectKeys(value: unknown, rand: () => number): unknown {
  if (Array.isArray(value)) return value.map((v) => injectKeys(v, rand));
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) out[key] = injectKeys(child, rand);
  out[`x${MARKER}${Math.floor(rand() * 1e6)}`] = randomPayload(rand, 0);
  return out;
}

type Path = (string | number)[];

// The event's or observation's type: the policy and normalize dispatch on it.
const DISPATCH: Path = ['event_type', 'type'];

/**
 * Replaces string leaves, except the type, with a leak, and records where in
 * `hits`.
 */
function injectValues(value: unknown, rand: () => number, hits: Path[], at: Path = []): unknown {
  if (typeof value === 'string') {
    if ((at.length === 1 && DISPATCH.includes(at[0] as string)) || rand() >= 0.3) return value;
    hits.push(at);
    return pick(rand, LEAKS);
  }
  if (Array.isArray(value)) return value.map((v, i) => injectValues(v, rand, hits, [...at, i]));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, child]) => [k, injectValues(child, rand, hits, [...at, k])]),
  );
}

function valueAt(value: unknown, path: Path): unknown {
  return path.reduce<unknown>(
    (node, step) => (node !== null && typeof node === 'object' ? (node as never)[step] : undefined),
    value,
  );
}

function objectCount(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((n: number, v) => n + objectCount(v), 0);
  if (value === null || typeof value !== 'object') return 0;
  return 1 + Object.values(value).reduce((n: number, v) => n + objectCount(v), 0);
}

function stringValues(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringValues);
  if (value === null || typeof value !== 'object') return [];
  return Object.values(value).flatMap(stringValues);
}

/** Every key path in a JSON value, with array indexes collapsed to []. */
function keyPaths(value: unknown, at = '$'): string[] {
  if (Array.isArray(value)) return value.flatMap((v) => keyPaths(v, `${at}[]`));
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) => [`${at}.${k}`, ...keyPaths(v, `${at}.${k}`)]);
}

const ALL_NAMES = new Set([
  'general-purpose',
  'example-rule',
  'example-command',
  'example-skill',
  'example-skill-two',
]);

// Every contract fixture, plus the shapes no fixture has: ext.fwcoach with
// credits, and a pdlc type with extra pdlc keys.
const CORPUS = [...FIXTURES.map(fixture), withCredits(), pdlcStage()];

function fuzzCase(seed: number) {
  const rand = mulberry32(seed);
  const clean = pick(rand, CORPUS);
  const level = pick(rand, ['L0', 'L1'] as const);
  const knownNames = rand() < 0.5 ? ALL_NAMES : new Set<string>();
  return { rand, level, knownNames, clean };
}

// What the policy may put where a value was: ADR 0015 placeholders, and the
// fixed values the contract requires for timestamps, event IDs and the version.
const PLACEHOLDERS = [
  'withheld',
  'custom',
  'other',
  '1970-01-01T00:00:00.000Z',
  '00000000-0000-0000-0000-000000000000',
  '2.0',
];

const SEEDS = Array.from({ length: 400 }, (_, i) => i + 1);

describe('applyPolicy fuzz', () => {
  it('generates inputs that carry the marker at every depth', () => {
    const { rand, clean } = fuzzCase(1);
    const input = injectKeys(clean, rand);
    const marked = keyPaths(input).filter((p) => p.split('.').pop()?.startsWith(`x${MARKER}`));
    expect(marked).toHaveLength(objectCount(clean));
  });

  it('strips every key outside the tables, at every depth, and still sends', () => {
    for (const seed of SEEDS) {
      const { rand, level, knownNames, clean } = fuzzCase(seed);
      const input = injectKeys(clean, rand) as TelemetryEvent;
      const result = applyPolicy(input, level, knownNames);
      expect(result, `seed ${seed}`).toMatchObject({ action: 'send' });
      const out = result.action === 'send' ? result.event : null;
      expect(JSON.stringify(out), `seed ${seed}`).not.toContain(MARKER);
      const allowed = new Set(keyPaths(clean));
      expect(
        keyPaths(out).filter((p) => !allowed.has(p)),
        `seed ${seed}`,
      ).toEqual([]);
    }
  });

  it('sends a placeholder, never prompt text, paths or file contents, from allowed fields', () => {
    for (const seed of SEEDS) {
      const { rand, level, knownNames, clean } = fuzzCase(seed);
      const hits: Path[] = [];
      const input = injectValues(injectKeys(clean, rand), rand, hits) as TelemetryEvent;
      const result = applyPolicy(input, level, knownNames);
      expect(result, `seed ${seed}`).toMatchObject({ action: 'send' });
      const out = result.action === 'send' ? result.event : null;
      expect(JSON.stringify(result), `seed ${seed}`).not.toContain(MARKER);
      expect(() => TelemetryEvent.parse(out), `seed ${seed}`).not.toThrow();
      // Each leak is gone with its key, or replaced by a fixed value.
      const replacements = [...PLACEHOLDERS, undefined, null, clean.event_type, clean.schema];
      expect(
        hits.map((path) => valueAt(out, path)).filter((v) => !replacements.includes(v as never)),
        `seed ${seed}`,
      ).toEqual([]);
    }
  });

  // The daemon writes heartbeats itself, so they get the same check as
  // adapter events: no leak in a value survives.
  it('never sends prompt text, paths or file contents in heartbeat data', () => {
    for (const seed of SEEDS) {
      const rand = mulberry32(seed);
      const level = pick(rand, ['L0', 'L1'] as const);
      const input = injectValues(injectKeys(heartbeat(HEARTBEAT_DATA), rand), rand, []);
      const result = applyPolicy(input as TelemetryEvent, level);
      const out = result.action === 'send' ? result.event : null;
      expect(
        stringValues(out).filter((v) => v.includes(MARKER)),
        `seed ${seed}`,
      ).toEqual([]);
    }
  });
});

// AC4: the real path. Adapter observations, with extra keys at every depth and
// leaks in their values, go through normalize and the policy as the daemon
// runs them (toSendable in daemon.ts).
function observationOf(event: TelemetryEvent): Observation {
  return {
    type: event.event_type,
    occurredAt: event.occurred_at,
    sourceKey: [event.event_id],
    msg: event.msg,
    session: {
      sessionId: event.session.session_id,
      conversationId: event.session.conversation_id,
      promptId: event.session.prompt_id,
      source: event.session.source,
    },
    model: { name: event.model.name, id: event.model.id },
    repoName: event.repo.name,
    data: event.data,
  };
}

const OBSERVATIONS: Observation[] = [
  ...FIXTURES.map((name) => observationOf(fixture(name))),
  {
    ...observationOf(fixture('token_usage')),
    subagent: { parentSessionId: 'sess-1', subagentId: 'sub-1' },
    credits: CREDITS_EXT.fwcoach.credits,
  },
  {
    ...observationOf(fixture('sessionStart')),
    type: EventType.PdlcStageStarted,
    data: { stage: 'design-review', gate: { passed: true } },
  },
];

// Kiro and Cursor Agent go out with ext.fwcoach.harness set.
const HARNESSES = [Harness.ClaudeCode, Harness.Kiro, Harness.CursorAgent];

/** Every leaf in a JSON value with its table path, list indexes collapsed to []. */
function leaves(value: unknown, at = ''): [string, unknown][] {
  if (Array.isArray(value)) return value.flatMap((v) => leaves(v, `${at}[]`));
  if (value === null || typeof value !== 'object') return [[at, value]];
  return Object.entries(value).flatMap(([k, v]) => leaves(v, at === '' ? k : `${at}.${k}`));
}

/**
 * A leaf may be on the wire if its type's contracts table lists it for the
 * level, or if it holds the fixed value ADR 0015 sends for a field the
 * contract requires: `withheld`, the event type as msg, a null repo name.
 */
function allowedOnWire(type: EventType, level: 'L0' | 'L1', path: string, value: unknown) {
  return (
    FIELD_ALLOWLIST[type][level].includes(path) ||
    value === 'withheld' ||
    (path === 'msg' && value === type) ||
    (path === 'repo.name' && value === null)
  );
}

const OBSERVATION_RUNS = 10_000;

describe('normalize and applyPolicy fuzz, from adapter observations', () => {
  it(`sends no field outside the contracts table across ${OBSERVATION_RUNS} observations`, () => {
    const violations: string[] = [];
    const sent = new Set<string>();
    for (let seed = 1; seed <= OBSERVATION_RUNS; seed++) {
      const rand = mulberry32(seed);
      const level = pick(rand, ['L0', 'L1'] as const);
      const knownNames = rand() < 0.5 ? ALL_NAMES : new Set<string>();
      const harness = pick(rand, HARNESSES);
      const clean = pick(rand, OBSERVATIONS);
      const keyed = rand() < 0.8 ? injectKeys(clean, rand) : clean;
      const obs = (rand() < 0.5 ? injectValues(keyed, rand, []) : keyed) as Observation;
      let event: TelemetryEvent;
      try {
        event = normalize(obs, {
          harness,
          harnessVersion: '1.0.0',
          agentVersion: '0.1.0',
          deviceId: 'dev_TEST',
        });
      } catch {
        // The contract refused it, so it never reaches the policy or the wire.
        continue;
      }
      const result = applyPolicy(event, level, knownNames);
      if (result.action === 'drop') continue;
      sent.add(`${result.event.event_type} ${level}`);
      if (JSON.stringify(result).includes(MARKER)) violations.push(`seed ${seed}: marker sent`);
      if (!TelemetryEvent.safeParse(result.event).success) violations.push(`seed ${seed}: not v2`);
      for (const [path, value] of leaves(result.event)) {
        if (!allowedOnWire(result.event.event_type, level, path, value)) {
          violations.push(`seed ${seed}: ${path} at ${level}`);
        }
      }
    }
    expect(violations).toEqual([]);
    // Every type in the corpus reached the wire at both levels, so no case passed by being dropped.
    expect([...sent].sort()).toEqual(
      [...new Set(OBSERVATIONS.flatMap((o) => [`${o.type} L0`, `${o.type} L1`]))].sort(),
    );
  });
});
