import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { TelemetryEvent } from './event.js';
import { FwcoachExt } from './proposed.js';

describe('FwcoachExt.edit', () => {
  it('accepts line counts for one edit', () => {
    const parsed = FwcoachExt.parse({ edit: { lines_added: 12, lines_removed: 0 } });
    expect(parsed.edit).toEqual({ lines_added: 12, lines_removed: 0 });
  });

  it('keeps a count that was not recorded absent', () => {
    expect(FwcoachExt.parse({ edit: { lines_added: 4 } }).edit).toEqual({ lines_added: 4 });
  });

  it('strips a path, so an edit can only carry counts', () => {
    const parsed = FwcoachExt.parse({ edit: { lines_added: 1, path: 'src/example.ts' } });
    expect(parsed.edit).toEqual({ lines_added: 1 });
  });

  it('rejects a negative count', () => {
    expect(FwcoachExt.safeParse({ edit: { lines_removed: -1 } }).success).toBe(false);
  });
});

describe('docs/contracts/proposed-fields.md', () => {
  // Freshworks pastes these into their payload document, so each full example must be valid.
  const doc = readFileSync(
    join(import.meta.dirname, '..', '..', '..', 'docs', 'contracts', 'proposed-fields.md'),
    'utf8',
  );
  const examples = [...doc.matchAll(/```json\n([\s\S]*?)```/g)]
    .map((m) => JSON.parse(m[1] ?? '') as Record<string, unknown>)
    // Partial examples ("envelope as above") have no schema key.
    .filter((e) => 'schema' in e);

  it('has full examples', () => {
    expect(examples.length).toBeGreaterThan(0);
  });

  it.each(examples.map((e) => [e['event_type'], e]))('the %s example parses', (_, example) => {
    const parsed = TelemetryEvent.safeParse(example);
    expect(parsed.error?.issues ?? []).toEqual([]);
  });
});
