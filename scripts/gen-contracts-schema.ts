/**
 * pnpm gen:contracts-schema: writes packages/contracts/schema/*.json from the Zod
 * schemas with zod's own toJSONSchema. CI regenerates them and fails on a
 * diff, so the committed files always match the contracts.
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { jsonSchemas } from '@fwcoach/contracts';
import { format, resolveConfig } from 'prettier';

const OUT = fileURLToPath(new URL('../packages/contracts/schema/', import.meta.url));

mkdirSync(OUT, { recursive: true });
const schemas = jsonSchemas();
// A schema that no longer exists must not linger as a stale file.
for (const file of readdirSync(OUT)) {
  if (!(file in schemas)) rmSync(join(OUT, file));
}
for (const [file, schema] of Object.entries(schemas)) {
  const path = join(OUT, file);
  const options = (await resolveConfig(path)) ?? {};
  writeFileSync(path, await format(JSON.stringify(schema), { ...options, filepath: path }));
}
