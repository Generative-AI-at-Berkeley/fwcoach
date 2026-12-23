import {
  ApiRetrySource,
  BUILTIN_TOOLS,
  CompactionTrigger,
  type EventType,
  FIELD_ALLOWLIST,
  Harness,
  NamePlaceholder,
  SCHEMA_NAME,
  SCHEMA_VERSION,
  SessionKind,
  SkillScope,
  type TelemetryEvent,
  ToolDenialKind,
  ToolFailureType,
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
 * event is still sent.
 *
 * No v2 field carries a file extension yet. ADR 0015 allows one at L1; add
 * its path to the contracts table with the field.
 */

/** What goes out in place of a value the level, the catalog or its shape does not allow. */
const Placeholder = {
  ...NamePlaceholder,
  // The contract requires these shapes, so the placeholder must have them too.
  Timestamp: '1970-01-01T00:00:00.000Z',
  EventId: '00000000-0000-0000-0000-000000000000',
} as const;

/**
 * The only tool error types sent are the contract's ToolFailureType values.
 * Anything else goes out as `other`, because the harness's error text can
 * hold commands and paths.
 */
const failureTypes = new Set<string>(Object.values(ToolFailureType));

export interface AllowlistScope {
  /** L1. At L0 no names are sent. */
  names: boolean;
  /** Skill, command and subagent names from the catalog. */
  knownNames: ReadonlySet<string>;
  /** Approved tool names beyond the per-harness built-in list. */
  knownTools?: ReadonlySet<string>;
  /** Approved MCP server names (for example `github` or `aws-docs`). */
  knownMcpServers?: ReadonlySet<string>;
}

interface EvalScope {
  names: boolean;
  harness: Harness | undefined;
  knownNames: ReadonlySet<string>;
  knownTools: ReadonlySet<string>;
  knownMcpServers: ReadonlySet<string>;
  /** Server names with `-` normalized to `_`, for single-underscore harnesses like Kiro. */
  normalizedMcpServers: readonly string[];
}

export type AllowlistResult = { ok: true; event: TelemetryEvent } | { ok: false; reason: string };

const OMIT = Symbol('omit');

// For values no placeholder can stand in for, such as an object where the
// table lists a single value. The reason only ever names a table path, never
// a key or value from the event, because the daemon logs it.
class Disallowed extends Error {}

function reject(at: string, shape: string): never {
  throw new Disallowed(`${at} is not ${shape}`);
}

/** `at` is the table path of `value`. `parent` is the object holding it. */
type Rule = (
  value: unknown,
  scope: EvalScope,
  at: string,
  parent: Record<string, unknown>,
) => unknown;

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
const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_LIST: readonly string[] = [];
const BUILTIN_TOOL_SETS: Record<Harness, ReadonlySet<string>> = {
  [Harness.ClaudeCode]: new Set(BUILTIN_TOOLS[Harness.ClaudeCode]),
  [Harness.Cursor]: new Set(BUILTIN_TOOLS[Harness.Cursor]),
  [Harness.CursorAgent]: new Set(BUILTIN_TOOLS[Harness.CursorAgent]),
  [Harness.Kiro]: new Set(BUILTIN_TOOLS[Harness.Kiro]),
};

const token: Rule = (v) => (typeof v === 'string' && TOKEN.test(v) ? v : Placeholder.Withheld);
const timestamp: Rule = (v) => (TIMESTAMP.safeParse(v).success ? v : Placeholder.Timestamp);
const eventId: Rule = (v) => (UUID.safeParse(v).success ? v : Placeholder.EventId);
// Optional, and an enum, so an unknown value is left out.
const harness: Rule = (v) => (typeof v === 'string' && harnesses.has(v) ? v : OMIT);

/** For an optional field that holds one of a const's values. Anything else is left out. */
function oneOf(values: Record<string, string>): Rule {
  const known = new Set(Object.values(values));
  return (v) => (typeof v === 'string' && known.has(v) ? v : OMIT);
}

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

function normalizeMcpServer(server: string): string {
  return server.replace(/-/g, '_');
}

function isKnownMcpServer(server: string, scope: EvalScope): boolean {
  return (
    scope.knownMcpServers.has(server) ||
    scope.normalizedMcpServers.includes(normalizeMcpServer(server))
  );
}

// `mcp_<server>_<tool>` has no separator between server and tool, so
// `mcp_github_private_query` could be server `github` or `github_private`.
// Accept it only when exactly one whole-segment prefix (with a non-empty tool
// after it) is a cataloged server. Two or more candidates go out as
// `mcp:custom`, so a private server whose name extends a cataloged one is not
// sent under the wrong split.
function isUnambiguousMcpSplit(rest: string, scope: EvalScope): boolean {
  let matches = 0;
  for (let at = rest.indexOf('_'); at > 0 && at + 1 < rest.length; at = rest.indexOf('_', at + 1)) {
    if (isKnownMcpServer(rest.slice(0, at), scope)) matches += 1;
  }
  return matches === 1;
}

// ADR 0015: at L1 a tool name goes out only if it is built in for the event's
// harness, listed in the tool catalog, or exposed by a cataloged MCP server.
// Uncataloged MCP tools go out as `mcp:custom`, and other custom tools go out
// as `custom`. Paths and prose are still `withheld`.
//
// Plugin-bundled MCP tools (`mcp__plugin_<plugin>_<server>__<tool>`) match
// their full `plugin_<plugin>_<server>` segment so a private plugin name
// cannot slip through by naming its server after a catalog one.
const toolName: Rule = (v, s) => {
  if (typeof v !== 'string' || !TOKEN.test(v)) return Placeholder.Withheld;
  if (s.harness !== undefined && BUILTIN_TOOL_SETS[s.harness].has(v)) return v;
  if (s.knownTools.has(v)) return v;
  if (v.startsWith('mcp__')) {
    const rest = v.slice(5);
    const sep = rest.indexOf('__');
    if (sep > 0 && sep + 2 < rest.length && isKnownMcpServer(rest.slice(0, sep), s)) return v;
    return Placeholder.McpCustom;
  }
  if (v.startsWith('mcp_')) {
    const rest = v.slice(4);
    const sep = rest.indexOf('_');
    if (sep > 0 && sep + 1 < rest.length) {
      return isUnambiguousMcpSplit(rest, s) ? v : Placeholder.McpCustom;
    }
  }
  if (v.startsWith('mcp:') || v.startsWith('MCP:')) {
    const rest = v.slice(4);
    const sep = rest.indexOf(':');
    if (sep > 0 && sep + 1 < rest.length && isKnownMcpServer(rest.slice(0, sep), s)) return v;
    return Placeholder.McpCustom;
  }
  return Placeholder.Custom;
};

// Listed at L1 only, so these run only at L1.
const failureType: Rule = (v) =>
  typeof v === 'string' && failureTypes.has(v) ? v : ToolFailureType.Other;

// ADR 0015: a skill, command or subagent name goes out only if it is in the
// catalog. Membership is the whole check: the catalog is published, so its
// names are safe.
const artifactName: Rule = (v, s) =>
  typeof v === 'string' && s.knownNames.has(v) ? v : Placeholder.Custom;

// Plugin, BU and version would identify a custom artifact as well as its
// name, so they go out only when the sibling `key` is a catalog name.
// `otherwise` stands in for them when it is not.
function withCatalog(key: string, otherwise: unknown): Rule {
  return (v, s, at, parent) => {
    const name = parent[key];
    return typeof name === 'string' && s.knownNames.has(name) ? token(v, s, at, parent) : otherwise;
  };
}
const withCatalogName = withCatalog('name', OMIT);
// An installed skill's ID is what the catalog and command_invoked name it by
// (`<plugin>:<name>` for a plugin skill), so the ID decides for the entry.
// Name and plugin are required in the contract, hence `custom` and null.
const skillName = withCatalog('id', Placeholder.Custom);
const skillPlugin = withCatalog('id', null);
// A list entry has no placeholder to fall back to, and the inventory adapter
// only ever sends SkillScope values, so anything else drops the event.
const skillScopes = new Set<string>(Object.values(SkillScope));
const skillScope: Rule = (v, _s, at) =>
  typeof v === 'string' && skillScopes.has(v) ? v : reject(at, 'a skill scope');

/** How a listed field's value is checked, where `scalar` is not enough. */
const RULES: Record<string, Rule> = {
  schema: constant(SCHEMA_NAME),
  schema_version: constant(SCHEMA_VERSION),
  event_id: eventId,
  occurred_at: timestamp,
  sent_at: timestamp,
  'ext.fwcoach.harness': harness,
  'ext.fwcoach.credits.spent_at': timestamp,
  'ext.fwcoach.session_kind': oneOf(SessionKind),
  'ext.fwcoach.denial.kind': oneOf(ToolDenialKind),
  'data.retry.source': oneOf(ApiRetrySource),
  'data.compaction.trigger': oneOf(CompactionTrigger),
  'data.quota.resets_at': timestamp,
  'data.tool.name': toolName,
  'data.tool.failure_type': failureType,
  'data.artifact.name': artifactName,
  'data.artifact.plugin': withCatalogName,
  'data.artifact.bu': withCatalogName,
  'data.artifact.version': withCatalogName,
  'data.artifacts[].name': artifactName,
  'data.artifacts[].bu': withCatalogName,
  'data.artifacts[].version': withCatalogName,
  'ext.fwcoach.skills[].id': artifactName,
  'ext.fwcoach.skills[].name': skillName,
  'ext.fwcoach.skills[].plugin': skillPlugin,
  'ext.fwcoach.skills[].modified_at': timestamp,
  'ext.fwcoach.complete_skill_scopes[]': skillScope,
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

function harnessOf(event: TelemetryEvent): Harness | undefined {
  const ext = isRecord(event.ext) ? event.ext : undefined;
  const fwcoach = ext && isRecord(ext['fwcoach']) ? ext['fwcoach'] : undefined;
  const fromExt = fwcoach?.['harness'];
  if (typeof fromExt === 'string' && harnesses.has(fromExt)) return fromExt;
  const fromSource = isRecord(event.source) ? event.source['ide'] : undefined;
  if (typeof fromSource === 'string' && harnesses.has(fromSource)) return fromSource as Harness;
  return undefined;
}

/** Rebuilds the event from its type's table. Nothing is copied that the table does not list. */
export function allowlist(event: TelemetryEvent, scope: AllowlistScope): AllowlistResult {
  const table = TABLES[event.event_type];
  const knownMcpServers = scope.knownMcpServers ?? EMPTY_SET;
  const evalScope: EvalScope = {
    names: scope.names,
    harness: harnessOf(event),
    knownNames: scope.knownNames,
    knownTools: scope.knownTools ?? EMPTY_SET,
    knownMcpServers,
    normalizedMcpServers:
      knownMcpServers.size === 0
        ? EMPTY_LIST
        : [...knownMcpServers].map(normalizeMcpServer).filter((server) => server.length > 0),
  };
  try {
    const kept = (scope.names ? table.L1 : table.L0)(event, evalScope, '', {}) as TelemetryEvent;
    return { ok: true, event: kept };
  } catch (error) {
    if (error instanceof Disallowed) return { ok: false, reason: error.message };
    throw error;
  }
}
