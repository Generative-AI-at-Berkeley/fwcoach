import { EventType, type TelemetryEvent } from '@fwcoach/contracts';

/**
 * ADR 0015: per event type, every field that may leave the device. A field
 * not in its table is removed, at any depth, including inside `data` and
 * `ext`. A field that is in the table must also have the shape its rule
 * expects, so an adapter that maps prompt text, a path or file contents into
 * an allowed field gets the event dropped, not sent.
 *
 * The tables live in the collector, not in packages/contracts, although
 * `fwcoach show` and the backend may want them: they are the device's
 * policy, and a contracts change needs both teams' review.
 *
 * No v2 field carries a file extension yet. ADR 0015 allows one at L1; add
 * its row with the field.
 */

/** What goes out in place of a name the level or the catalog does not allow. */
const NamePlaceholder = {
  /** L1, a skill, command or subagent name that is not in the catalog. */
  Custom: 'custom',
  /** L0, any name the contract requires a string for. */
  Withheld: 'withheld',
} as const;

/**
 * The only tool error types sent. `error` is what the Cursor hook sends and
 * `interrupt` what the Claude Code adapter derives (docs/formats). Anything
 * else goes out as `other`, because the harness's error text can hold
 * commands and paths.
 */
const ToolFailureType = { Error: 'error', Interrupt: 'interrupt', Other: 'other' } as const;
const failureTypes = new Set<string>(Object.values(ToolFailureType));

export interface AllowlistScope {
  /** L1. At L0 no names are sent. */
  names: boolean;
  /** Skill, command and subagent names from the catalog. */
  knownNames: ReadonlySet<string>;
}

export type AllowlistResult = { ok: true; event: TelemetryEvent } | { ok: false; reason: string };

const OMIT = Symbol('omit');

// The reason only ever names a table path, never a key or value from the
// event, because the daemon logs it.
class Disallowed extends Error {}

function reject(at: string, shape: string): never {
  throw new Disallowed(`${at} is not ${shape}`);
}

type Rule = (value: unknown, scope: AllowlistScope, at: string) => unknown;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Identifiers, versions, model names and categories. No whitespace, so no
// prose or file contents. No slashes or `~`, so no paths.
const TOKEN = /^[\w.:#@+[\]-]{1,128}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

const num: Rule = (v, _s, at) =>
  typeof v === 'number' && Number.isFinite(v) ? v : reject(at, 'a number');
const bool: Rule = (v, _s, at) => (typeof v === 'boolean' ? v : reject(at, 'a boolean'));
const token: Rule = (v, _s, at) =>
  typeof v === 'string' && TOKEN.test(v) ? v : reject(at, 'a short identifier');
const timestamp: Rule = (v, _s, at) =>
  typeof v === 'string' && TIMESTAMP.test(v) ? v : reject(at, 'a timestamp');

function nullable(rule: Rule): Rule {
  return (v, s, at) => (v === null ? null : rule(v, s, at));
}

function constant(value: unknown): Rule {
  return () => value;
}

/** Keeps the listed keys that are present, each checked by its rule. Drops the rest. */
function object(shape: Record<string, Rule>): Rule {
  return (v, s, at) => {
    if (!isRecord(v)) reject(at, 'an object');
    const out: Record<string, unknown> = {};
    for (const [key, rule] of Object.entries(shape)) {
      if (v[key] === undefined) continue;
      const kept = rule(v[key], s, `${at}.${key}`);
      if (kept !== OMIT) out[key] = kept;
    }
    return out;
  };
}

function list(rule: Rule): Rule {
  return (v, s, at) =>
    Array.isArray(v) ? v.map((x) => rule(x, s, `${at}[]`)) : reject(at, 'a list');
}

/** Numbers, booleans, null and short identifiers, under identifier keys, nested freely. */
const structured: Rule = (v, s, at) => {
  if (Array.isArray(v)) return v.map((x) => structured(x, s, `${at}[]`));
  if (isRecord(v)) {
    return Object.fromEntries(
      Object.entries(v).map(([key, x]) => [
        TOKEN.test(key) ? key : reject(`${at}.*`, 'an identifier key'),
        structured(x, s, `${at}.*`),
      ]),
    );
  }
  if (v === null || typeof v === 'boolean') return v;
  return typeof v === 'number' ? num(v, s, at) : token(v, s, at);
};

const toolName: Rule = (v, s, at) => (s.names ? token(v, s, at) : NamePlaceholder.Withheld);

const failureType: Rule = (v, s) => {
  if (!s.names) return OMIT;
  return typeof v === 'string' && failureTypes.has(v) ? v : ToolFailureType.Other;
};

// ADR 0015: a skill, command or subagent name goes out only at L1 and only if
// it is in the catalog. Plugin, BU and version would identify a custom
// artifact just as well, so they go out only with a catalog name.
const artifactKind = object({ type: token, resolved: bool, scope: token });
const catalogArtifact = object({
  type: token,
  resolved: bool,
  scope: token,
  plugin: token,
  bu: token,
  version: token,
});
const artifact: Rule = (v, s, at) => {
  const name = isRecord(v) ? v['name'] : undefined;
  // Catalog membership is the whole check: the catalog is published, so its names are safe.
  if (s.names && typeof name === 'string' && s.knownNames.has(name)) {
    return { ...(catalogArtifact(v, s, at) as object), name };
  }
  return {
    ...(artifactKind(v, s, at) as object),
    name: s.names ? NamePlaceholder.Custom : NamePlaceholder.Withheld,
  };
};

const invocation = object({ source: token });

// TODO(AG-3): tables for the pdlc_* types and the pdlc block's stage keys.
// Until then their data and every pdlc key but `active` are removed.
const unmodelled = object({});

const DATA: Record<EventType, Rule> = {
  [EventType.SessionStart]: object({}),
  [EventType.SessionEnd]: object({
    session_summary: object({
      close_reason: token,
      end_reason: token,
      duration_s: num,
      pdlc_session: bool,
      phases: num,
      stages_started: num,
      stages_completed: num,
      turns: num,
    }),
  }),
  [EventType.InventorySnapshot]: object({
    inventory: object({
      ide: token,
      n_plugins: num,
      // The rule sources the v2 payload document lists. A new source needs a row.
      rules: object({ plugin: num, user: num, workflow: num, workflow_team: num }),
    }),
  }),
  [EventType.CommandInvoked]: object({ artifact, invocation }),
  [EventType.PdlcStageStarted]: unmodelled,
  [EventType.PdlcStageFileLoaded]: unmodelled,
  [EventType.PdlcGateCheck]: unmodelled,
  [EventType.PdlcStageCompleted]: unmodelled,
  [EventType.ToolFailed]: object({
    tool: object({
      name: toolName,
      failure_type: failureType,
      is_interrupt: bool,
      duration_ms: num,
    }),
  }),
  [EventType.AgentInvoked]: object({
    artifact,
    invocation,
    subagent: object({
      duration_ms: num,
      model: nullable(token),
      status: token,
      tokens: num,
      tool_calls: num,
    }),
    tool: object({ name: toolName }),
  }),
  [EventType.TokenUsage]: object({
    generation: object({ id: token, loop_count: num, status: token }),
    tokens: object({ input: num, output: num, cache_read: num, cache_write: num, total: num }),
  }),
  [EventType.PostToolUse]: object({
    artifacts: list(artifact),
    tool: object({ name: toolName, duration_ms: num }),
  }),
  [EventType.ArtifactFirstSeen]: object({ artifact }),
  // The daemon writes these itself, so their data passes through, checked only
  // for shape here and for content keys in applyPolicy.
  [EventType.DaemonHeartbeat]: structured,
  [EventType.EventRejected]: structured,
};

/** Event types whose `data` has no table and passes through. */
export const PASS_THROUGH: ReadonlySet<EventType> = new Set([
  EventType.DaemonHeartbeat,
  EventType.EventRejected,
]);

const nullableToken = nullable(token);

function envelope(type: EventType, data: Rule): Rule {
  return object({
    schema: token,
    schema_version: token,
    event_id: token,
    event_type: token,
    occurred_at: timestamp,
    sent_at: timestamp,
    // The adapter's msg is free text that names things, such as the skill.
    msg: constant(type),
    source: object({
      ide: token,
      ide_version: nullableToken,
      surface: nullableToken,
      hook_version: nullable(num),
      agent_version: nullableToken,
    }),
    device: object({
      device_id: token,
      machine_id: nullableToken,
      os: token,
      os_version: nullableToken,
    }),
    session: object({
      session_id: nullableToken,
      conversation_id: nullableToken,
      prompt_id: nullableToken,
      source: nullableToken,
    }),
    model: object({
      name: nullableToken,
      id: nullableToken,
      resolved: nullableToken,
      session: nullableToken,
    }),
    // ADR 0015: a folder name can name a confidential project.
    repo: constant({ name: null }),
    pdlc: object({ active: bool }),
    data,
    ext: object({
      fwcoach: object({
        harness: token,
        parent_session_id: token,
        is_subagent: bool,
        subagent_id: token,
        credits: object({ amount: num, unit: token, source: token, spent_at: timestamp }),
      }),
    }),
  });
}

const TABLES = Object.fromEntries(
  Object.entries(DATA).map(([type, data]) => [type, envelope(type as EventType, data)]),
) as Record<EventType, Rule>;

/** Rebuilds the event from its type's table. Nothing is copied that the table does not list. */
export function allowlist(event: TelemetryEvent, scope: AllowlistScope): AllowlistResult {
  try {
    return { ok: true, event: TABLES[event.event_type](event, scope, '$') as TelemetryEvent };
  } catch (error) {
    if (error instanceof Disallowed) return { ok: false, reason: error.message };
    throw error;
  }
}
