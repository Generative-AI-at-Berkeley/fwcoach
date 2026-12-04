import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { jsonSchemas } from './json-schema.js';

const dir = join(import.meta.dirname, '..', 'schema');

// CI also regenerates and diffs the files. This catches it before a push.
describe('committed JSON Schema', () => {
  const generated = jsonSchemas();

  it('has exactly one file per generated schema', () => {
    expect(readdirSync(dir).sort()).toEqual(Object.keys(generated).sort());
  });

  it.each(Object.keys(generated))(
    '%s matches the Zod schemas. Run pnpm contracts:schema.',
    (file) => {
      expect(JSON.parse(readFileSync(join(dir, file), 'utf8'))).toEqual(generated[file]);
    },
  );
});
