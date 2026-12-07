import type { Observation } from '../types.js';

/** Narrowing helpers for transcript records, which are untyped JSON. */
export type Json = Record<string, unknown>;
export const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
export const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
export const isTime = (v: string | undefined): v is string =>
  v !== undefined && !Number.isNaN(Date.parse(v));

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
