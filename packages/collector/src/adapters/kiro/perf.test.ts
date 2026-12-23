import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { KiroAdapter } from './index.js';
import { TURN_CREDIT_SOURCE } from './parser.js';

// Spec 6.1 and the AG-4 acceptance criteria: parsing 500 Kiro sessions adds
// under 2 seconds to a cold run. 500 copies of the synthetic two-turn session,
// spread over 10 workspace buckets as a busy machine would have them.
const SESSIONS = 500;
const BUDGET_MS = 2000;
// Timings on shared CI runners under --coverage are noise, so CI checks the
// sessions parse and the budget is checked on request, as in the Claude Code
// quality test: FWCOACH_PERF=1 pnpm vitest run --project unit kiro/perf
const PERF = process.env['FWCOACH_PERF'] === '1';
const FIXTURE = join(import.meta.dirname, '..', '..', '..', 'fixtures', 'kiro', 'normal', 'kiro');

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'fwcoach-kiro-perf-'));
  const bucket = readdirSync(join(FIXTURE, 'sessions'))[0] as string;
  const session = readdirSync(join(FIXTURE, 'sessions', bucket))[0] as string;
  const source = join(FIXTURE, 'sessions', bucket, session);
  for (let i = 0; i < SESSIONS; i += 1) {
    const dir = join(root, 'sessions', `bucket${String(i % 10).padStart(11, '0')}`);
    mkdirSync(dir, { recursive: true });
    cpSync(source, join(dir, `sess_perf-${String(i).padStart(4, '0')}`), { recursive: true });
  }
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('KiroAdapter performance', () => {
  it(`parses ${String(SESSIONS)} sessions on a cold run in under ${String(BUDGET_MS)} ms`, async () => {
    const adapter = new KiroAdapter({ root });
    const started = performance.now();
    const { observations, cursor } = await adapter.collect({
      since: undefined,
      signal: new AbortController().signal,
    });
    const elapsed = performance.now() - started;

    expect(Object.keys(cursor)).toHaveLength(SESSIONS);
    expect(observations.filter((o) => o.credits?.source === TURN_CREDIT_SOURCE)).toHaveLength(
      SESSIONS * 2,
    );
    if (PERF) expect(elapsed).toBeLessThan(BUDGET_MS);
  });
});
