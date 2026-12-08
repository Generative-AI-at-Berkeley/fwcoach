import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EventType, Harness } from '@fwcoach/contracts';
import { describe, expect, it } from 'vitest';

import type { HarnessAdapter, Observation } from './adapters/types.js';
import { DiskBuffer } from './buffer/disk-buffer.js';
import { CollectorConfig } from './config.js';
import { FileCursorStore } from './cursors.js';
import { collectOnce, type DaemonDeps } from './daemon.js';
import { dryRun, type DryRunOptions } from './dry-run.js';
import { createLogger } from './logger.js';

const silent = createLogger('silent');

const observation = (n: number, msg: string): Observation => ({
  type: EventType.SessionStart,
  occurredAt: '2026-10-07T11:40:19.000Z',
  sourceKey: ['s', n],
  msg,
  session: { sessionId: `s${String(n)}` },
  data: {},
});

/** Reads only what comes after its cursor, like a real adapter. */
const adapter = (observations: Observation[]): HarnessAdapter => ({
  harness: Harness.ClaudeCode,
  detect: () => Promise.resolve({ installed: true, formats: ['test'], warnings: [] }),
  collect: ({ since }) => {
    const from = Number(since?.['next'] ?? 0);
    return Promise.resolve({
      cursor: { next: observations.length },
      observations: observations.slice(from),
    });
  },
});

function options(stateDir: string, adapters: HarnessAdapter[]): DryRunOptions {
  return {
    config: CollectorConfig.parse({ ingestUrl: 'http://localhost:4318', stateDir }),
    adapters,
    logger: silent,
    agentVersion: '0.1.0',
    device: {
      id: () => Promise.resolve('dev_TEST'),
      credentialExpiresAt: () => Promise.resolve(null),
    },
  };
}

/**
 * A real pass that collected `sent` and `buffered`, and whose flush sent only
 * `sent` before stopping, so `buffered` is still waiting.
 */
async function stateAfterOnePass(
  stateDir: string,
  sent: Observation,
  buffered: Observation,
): Promise<void> {
  const disk = DiskBuffer.open(stateDir, 1_000_000, silent);
  const deps: DaemonDeps = {
    ...options(stateDir, [adapter([sent, buffered])]),
    buffer: disk,
    cursors: FileCursorStore.open(stateDir, silent),
    uploader: { upload: () => Promise.reject(new Error('not used')) },
  };
  await collectOnce(deps, new AbortController().signal);
  const [first] = await disk.peek({ maxEvents: 1, maxBytes: 1_000_000 });
  await disk.ack([first?.event_id ?? '']);
  disk.close();
}

function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir).map((name) => [
      name,
      createHash('sha256')
        .update(readFileSync(join(dir, name)))
        .digest('hex'),
    ]),
  );
}

describe('dryRun', () => {
  it('prints what is still buffered, then only what is new since the saved cursor', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'fwcoach-dry-run-'));
    const sent = observation(0, 'already sent');
    const buffered = observation(1, 'still buffered');
    await stateAfterOnePass(stateDir, sent, buffered);

    const messages = await dryRun(
      options(stateDir, [adapter([sent, buffered, observation(2, 'new since the cursor')])]),
      new AbortController().signal,
    );

    expect(messages.map((m) => m.payload.session.session_id)).toEqual(['s1', 's2']);
  });

  it('leaves stateDir exactly as it found it', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'fwcoach-dry-run-'));
    await stateAfterOnePass(stateDir, observation(0, 'a'), observation(1, 'b'));
    const before = snapshot(stateDir);

    await dryRun(
      options(stateDir, [adapter([observation(0, 'a'), observation(1, 'b'), observation(2, 'c')])]),
      new AbortController().signal,
    );

    expect(snapshot(stateDir)).toEqual(before);
  });

  it('leaves out events whose source.ide the default config holds', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'fwcoach-dry-run-'));
    const kiro = { ...adapter([observation(0, 'held')]), harness: Harness.Kiro };

    const messages = await dryRun(
      options(stateDir, [kiro, adapter([observation(1, 'sent')])]),
      new AbortController().signal,
    );

    expect(messages.map((m) => m.payload.session.session_id)).toEqual(['s1']);
  });

  it('does not create stateDir on a machine that never ran the collector', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'fwcoach-dry-run-'));

    const messages = await dryRun(
      options(join(parent, 'state'), [adapter([observation(0, 'first')])]),
      new AbortController().signal,
    );

    expect(messages.map((m) => m.payload.session.session_id)).toEqual(['s0']);
    expect(readdirSync(parent)).toEqual([]);
  });
});
