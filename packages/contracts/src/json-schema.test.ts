import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Ajv2020 } from 'ajv/dist/2020.js';
import ajvFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';

import { jsonSchemas } from './json-schema.js';

const dir = join(import.meta.dirname, '..', 'schema');
// ajv-formats is CommonJS. Under NodeNext its plugin is the `default` export.
const addFormats = ajvFormats.default;

// CI also regenerates and diffs the files. This catches it before a push.
describe('committed JSON Schema', () => {
  const generated = jsonSchemas();

  it('has exactly one file per generated schema', () => {
    expect(readdirSync(dir).sort()).toEqual(Object.keys(generated).sort());
  });

  it.each(Object.keys(generated))(
    '%s matches the Zod schemas. Run pnpm gen:contracts-schema.',
    (file) => {
      expect(JSON.parse(readFileSync(join(dir, file), 'utf8'))).toEqual(generated[file]);
    },
  );
});

// Validates without Zod, the way a consumer of the export would, so an export
// that drifts from what the fixtures (and so the collector) send fails here.
describe('v2 fixtures against the exported JSON Schema', () => {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const schema: unknown = JSON.parse(
    readFileSync(join(dir, 'telemetry-event.schema.json'), 'utf8'),
  );
  const validate = ajv.compile(schema as object);
  const fixtures = join(import.meta.dirname, '..', 'fixtures', 'v2');
  const files = readdirSync(fixtures).filter((f) => f.endsWith('.json'));
  const load = (file: string) =>
    JSON.parse(readFileSync(join(fixtures, file), 'utf8')) as Record<string, unknown>;

  it.each(files)('%s is valid', (file) => {
    validate(load(file));
    expect(validate.errors ?? []).toEqual([]);
  });

  it('rejects an event with a bad event_id', () => {
    const event = load('tool_failed.json');
    expect(validate({ ...event, event_id: 'not-a-uuid' })).toBe(false);
  });

  it('rejects an event without its data', () => {
    const { data: _data, ...rest } = load('tool_failed.json');
    expect(validate(rest)).toBe(false);
  });
});
