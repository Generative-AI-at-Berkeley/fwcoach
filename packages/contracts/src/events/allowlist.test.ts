import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { EventType } from '../event-type.js';
import { TelemetryEvent } from '../event.js';
import { Harness } from '../harness.js';
import { BUILTIN_TOOLS, FIELD_ALLOWLIST } from './allowlist.js';

function variant(type: EventType): z.ZodType {
  const found = TelemetryEvent.options.find((o) => o.shape.event_type.value === type);
  if (!found) throw new Error(`no schema for ${type}`);
  return found;
}

/** Whether the schema has a field at the path, in the tables' path grammar. */
function resolves(schema: z.ZodType, steps: string[]): boolean {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) {
    return resolves(schema.unwrap() as z.ZodType, steps);
  }
  // daemon_heartbeat's credential is a discriminated union. A path that any option has resolves.
  if (schema instanceof z.ZodUnion) {
    return (schema.options as z.ZodType[]).some((option) => resolves(option, steps));
  }
  const [step, ...rest] = steps;
  if (step === undefined) return true;
  if (schema instanceof z.ZodRecord) return resolves(schema.valueType as z.ZodType, rest);
  if (step === '[]')
    return schema instanceof z.ZodArray && resolves(schema.element as z.ZodType, rest);
  if (!(schema instanceof z.ZodObject)) return false;
  const field = schema.shape[step] as z.ZodType | undefined;
  return field !== undefined && resolves(field, rest);
}

const steps = (path: string) => path.replace(/\[\]/g, '.[]').split('.');

describe('FIELD_ALLOWLIST', () => {
  it.each(Object.values(EventType))('lists only fields the %s schema has', (type) => {
    const { L1 } = FIELD_ALLOWLIST[type];
    expect(L1.filter((path) => !resolves(variant(type), steps(path)))).toEqual([]);
  });

  it.each(Object.values(EventType))('lists every %s L0 field at L1 too', (type) => {
    const { L0, L1 } = FIELD_ALLOWLIST[type];
    expect(L0.filter((path) => !L1.includes(path))).toEqual([]);
  });
});

const TOOL_FIXTURES = ['agent_invoked', 'postToolUse', 'tool_failed'] as const;

describe('BUILTIN_TOOLS', () => {
  it.each(Object.values(Harness))(
    'has unique, identifier-shaped built-in tool names for %s',
    (harness) => {
      const tools = BUILTIN_TOOLS[harness];
      expect(tools.length).toBeGreaterThan(0);
      expect(new Set(tools).size).toBe(tools.length);
      expect(tools.filter((name) => !/^[A-Za-z][A-Za-z0-9_]*$/.test(name))).toEqual([]);
    },
  );

  it.each(TOOL_FIXTURES)('includes the %s fixture tool name for its harness', (name) => {
    const path = fileURLToPath(new URL(`../../fixtures/v2/${name}.json`, import.meta.url));
    const event = TelemetryEvent.parse(JSON.parse(readFileSync(path, 'utf8')));
    const harness = event.source.ide as Harness;
    const tool = (event.data as { tool: { name: string } }).tool.name;
    expect(BUILTIN_TOOLS[harness]).toContain(tool);
  });
});
