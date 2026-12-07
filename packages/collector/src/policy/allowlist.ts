import {
  type EventType,
  FIELD_ALLOWLIST,
  Harness,
  SCHEMA_NAME,
  SCHEMA_VERSION,
  type TelemetryEvent,
} from '@fwcoach/contracts';
import { z } from 'zod';

/**
 * ADR 0015. FIELD_ALLOWLIST in packages/contracts lists, per event type, the
 * fields that may leave the device at L0 and L1. This file builds each
 * type's rule from those paths and decides how each value is checked. A
 * field not listed for the level is removed, at any depth, including inside
 * `data` and `ext`. A string field that is listed must also have the shape
 * its rule expects. If an adapter maps prompt text, a path or file contents
 * into one, that value is replaced with a placeholder and the rest of the
 * event is still sent. The result lists the table paths replaced, never the
 * values.
 *
 * No v2 field carries a file extension yet. ADR 0015 allows one at L1; add
 * its path to the contracts table with the field.
 */

/** What goes out in place of a value the level, the catalog or its shape does not allow. */
const Placeholder = {
  /** L1, a skill, command or subagent name that is not in the catalog. */
  Custom: 'custom',
  /** Any other string: a name at L0, or a value with the wrong shape. */
  Withheld: 'withheld',
  // The contract requires these shapes, so the placeholder must have them too.
  Timestamp: '1970-01-01T00:00:00.000Z',
  EventId: '00000000-0000-0000-0000-000000000000',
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

export type AllowlistResult =
  { ok: true; event: TelemetryEvent; withheld: string[] } | { ok: false; reason: string };

interface Ctx extends AllowlistScope {
  /** Table paths whose value was replaced with a placeholder. */
  withheld: string[];
}

const OMIT = Symbol('omit');

// For values no placeholder can stand in for, such as an object where the
// table lists a single value. The reason only ever names a table path, never
// a key or value from the event, because the daemon logs it.
class Disallowed extends Error {}

function reject(at: string, shape: string): never {
  throw new Disallowed(`${at} is not ${shape}`);
}

/** `at` is the table path of `value`. `parent` is the object holding it. */
type Rule = (value: unknown, ctx: Ctx, at: string, parent: Record<string, unknown>) => unknown;

function withhold(ctx: Ctx, at: string, placeholder: unknown): unknown {
  ctx.withheld.push(at);
  return placeholder;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function join(at: string, key: string): string {
  return at === '' ? key : `${at}.${key}`;
}

// Identifiers, versions, model names and categories. No whitespace, so no
// prose or file contents. No slashes or `~`, so no paths.
const TOKEN = /^[\w.:#@+[\]-]{1,128}$/;
const TIMESTAMP = z.iso.datetime({ offset: true });
const UUID = z.uuid();
const harnesses = new Set<string>(Object.values(Harness));

const token: Rule = (v, s, at) =>
  typeof v === 'string' && TOKEN.test(v) ? v : withhold(s, at, Placeholder.Withheld);
const timestamp: Rule = (v, s, at) =>
  TIMESTAMP.safeParse(v).success ? v : withhold(s, at, Placeholder.Timestamp);
const eventId: Rule = (v, s, at) =>
  UUID.safeParse(v).success ? v : withhold(s, at, Placeholder.EventId);
// Optional, and an enum, so an unknown value is left out.
const harness: Rule = (v, s, at) =>
  typeof v === 'string' && harnesses.has(v) ? v : withhold(s, at, OMIT);

/** The default for a listed field: a number, boolean, null or short identifier. */
const scalar: Rule = (v, s, at, parent) => {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : reject(at, 'a finite number');
  if (typeof v === 'string') return token(v, s, at, parent);
  return reject(at, 'a single value');
};

function constant(value: unknown): Rule {
  return () => value;
}

/** Keeps the listed keys that are present, each checked by its rule. Drops the rest. */
function object(shape: Record<string, Rule>): Rule {
  return (v, s, at) => {
    if (!isRecord(v)) reject(at || '$', 'an object');
    const out: Record<string, unknown> = {};
    for (const [key, rule] of Object.entries(shape)) {
      if (v[key] === undefined) continue;
      const kept = rule(v[key], s, join(at, key), v);
      if (kept !== OMIT) out[key] = kept;
    }
    return out;
  };
}

function list(rule: Rule): Rule {
  return (v, s, at, parent) =>
    Array.isArray(v) ? v.map((x) => rule(x, s, `${at}[]`, parent)) : reject(at, 'a list');
}

/** Numbers, booleans, null and short identifiers, under identifier keys, nested freely. */
const structured: Rule = (v, s, at, parent) => {
  if (Array.isArray(v)) return v.map((x) => structured(x, s, `${at}[]`, parent));
  if (isRecord(v)) {
    // A key is not a value, so one with the wrong shape is left out, not replaced.
    const out: Record<string, unknown> = {};
    for (const [key, x] of Object.entries(v)) {
      if (TOKEN.test(key)) out[key] = structured(x, s, `${at}.*`, v);
      else withhold(s, `${at}.*`, OMIT);
    }
    return out;
  }
  return scalar(v, s, at, parent);
};

// Listed at L1 only, so these run only at L1.
const failureType: Rule = (v) =>
  typeof v === 'string' && failureTypes.has(v) ? v : ToolFailureType.Other;

// ADR 0015: a skill, command or subagent name goes out only if it is in the
// catalog. Membership is the whole check: the catalog is published, so its
// names are safe.
const artifactName: Rule = (v, s) =>
  typeof v === 'string' && s.knownNames.has(v) ? v : Placeholder.Custom;

// Plugin, BU and version would identify a custom artifact as well as its name.
const withCatalogName: Rule = (v, s, at, parent) => {
  const name = parent['name'];
  return typeof name === 'string' && s.knownNames.has(name) ? token(v, s, at, parent) : OMIT;
};

/** How a listed field's value is checked, where `scalar` is not enough. */
const RULES: Record<string, Rule> = {
  schema: constant(SCHEMA_NAME),
  schema_version: constant(SCHEMA_VERSION),
  event_id: eventId,
  occurred_at: timestamp,
  sent_at: timestamp,
  'ext.fwcoach.harness': harness,
  'ext.fwcoach.credits.spent_at': timestamp,
  'data.tool.failure_type': failureType,
  'data.artifact.name': artifactName,
  'data.artifact.plugin': withCatalogName,
  'data.artifact.bu': withCatalogName,
  'data.artifact.version': withCatalogName,
  'data.artifacts[].name': artifactName,
  'data.artifacts[].bu': withCatalogName,
  'data.artifacts[].version': withCatalogName,
};

/** Names the contract requires. Where a type has one but the level does not list it, it is withheld. */
const REQUIRED_NAMES = ['data.tool.name', 'data.artifact.name', 'data.artifacts[].name'];

/** Fields the contract requires that the table does not list, and the fixed value sent instead. */
function placeholders(type: EventType, listed: readonly string[]): Record<string, Rule> {
  const ofType = FIELD_ALLOWLIST[type].L1;
  const withheld = REQUIRED_NAMES.filter((p) => ofType.includes(p) && !listed.includes(p));
  return {
    // The adapter's msg is free text that names things, such as the skill.
    msg: constant(type),
    // ADR 0015: a folder name can name a confidential project.
    'repo.name': constant(null),
    ...Object.fromEntries(withheld.map((p) => [p, constant(Placeholder.Withheld)])),
    ...(listed.some((p) => p.startsWith('data.')) ? {} : { data: object({}) }),
  };
}

/** Turns table paths, relative to `at`, into one rule. */
function build(paths: readonly string[], at: string, leaf: (path: string) => Rule): Rule {
  if (paths.includes('')) return leaf(at);
  if (paths.includes('*')) return structured;
  const children = new Map<string, string[]>();
  for (const path of paths) {
    const [head = '', ...rest] = path.split('.');
    children.set(head, [...(children.get(head) ?? []), rest.join('.')]);
  }
  const shape: Record<string, Rule> = {};
  for (const [head, rest] of children) {
    const key = head.replace(/\[\]$/, '');
    const rule = build(rest, join(at, head), leaf);
    shape[key] = key === head ? rule : list(rule);
  }
  return object(shape);
}

function compile(type: EventType, listed: readonly string[]): Rule {
  const fixed = placeholders(type, listed);
  return build([...listed, ...Object.keys(fixed)], '', (p) => fixed[p] ?? RULES[p] ?? scalar);
}

const TABLES = Object.fromEntries(
  Object.entries(FIELD_ALLOWLIST).map(([type, { L0, L1 }]) => [
    type,
    { L0: compile(type as EventType, L0), L1: compile(type as EventType, L1) },
  ]),
) as Record<EventType, { L0: Rule; L1: Rule }>;

/** Rebuilds the event from its type's table. Nothing is copied that the table does not list. */
export function allowlist(event: TelemetryEvent, scope: AllowlistScope): AllowlistResult {
  const ctx: Ctx = { ...scope, withheld: [] };
  const table = TABLES[event.event_type];
  try {
    const kept = (scope.names ? table.L1 : table.L0)(event, ctx, '', {}) as TelemetryEvent;
    return { ok: true, event: kept, withheld: ctx.withheld };
  } catch (error) {
    if (error instanceof Disallowed) return { ok: false, reason: error.message };
    throw error;
  }
}
