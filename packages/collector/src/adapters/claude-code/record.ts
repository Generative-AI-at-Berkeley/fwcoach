import type { Observation } from '../types.js';

/** Narrowing helpers for transcript records, which are untyped JSON. */
export type Json = Record<string, unknown>;
export const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
export const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
export const isTime = (v: string | undefined): v is string =>
  v !== undefined && !Number.isNaN(Date.parse(v));
/** A count the harness recorded. Anything else is not a measurement, so it is left out. */
export const count = (v: unknown): number | undefined =>
  Number.isInteger(v) && (v as number) >= 0 ? (v as number) : undefined;
/** A duration or delay the harness recorded. */
export const millis = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
// Categories, codes and model IDs are short identifiers. Anything else could be
// text or a path, so it is left out.
const CODE = /^[\w.:-]{1,128}$/;
/** The value if it is a short identifier such as an error type or a model ID. */
export const code = (v: unknown): string | undefined =>
  typeof v === 'string' && CODE.test(v) ? v : undefined;

/** Builds the shared part of an observation for one record. */
export type Base = (
  type: Observation['type'],
  msg: string,
  ...key: (string | number)[]
) => Omit<Observation, 'data'>;

/** Tool calls still waiting for a result: id to [tool name, timestamp]. */
export type Pending = Record<string, [string, string]>;

/** agentType from a subagent's meta.json, if it can be read. */
export type AgentLookup = (agentId: string) => string | undefined;
