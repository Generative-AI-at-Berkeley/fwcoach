import { describe, expect, it } from 'vitest';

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
