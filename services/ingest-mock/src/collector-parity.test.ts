import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  collectOnce,
  CollectorConfig,
  createLogger,
  DiskBuffer,
  dryRun,
  FileCursorStore,
  flushOnce,
  formatMessages,
  HttpUploader,
  recordSent,
  SentLog,
  StaticCredentialProvider,
  type DaemonDeps,
  type HarnessAdapter,
  type Observation,
} from '@fwcoach/collector';
import { EventType, Harness } from '@fwcoach/contracts';
import { afterAll, describe, expect, it } from 'vitest';

import { buildApp } from './app.js';
import { MemoryEventStore } from './store/memory-store.js';

/**
 * Issue 10, AC5: `--dry-run` output and `fwcoach show` match what ingest
 * stored, field for field. The collector cannot import services, so the
 * check lives here, with the collector's own functions on one side and this
 * mock's store on the other.
 */
const store = new MemoryEventStore();
const app = buildApp({ store, logger: false });
await app.listen({ port: 0, host: '127.0.0.1' });
afterAll(() => app.close());
const ingestUrl = `http://127.0.0.1:${String((app.server.address() as AddressInfo).port)}`;

const silent = createLogger('silent');
const agentVersion = '0.1.0';
const stateDir = mkdtempSync(join(tmpdir(), 'fwcoach-parity-'));
const config = CollectorConfig.parse({ ingestUrl, stateDir, devToken: 'dev_TEST' });
const device = {
  id: () => Promise.resolve('dev_TEST'),
  credentialExpiresAt: () => Promise.resolve(null),
};

const observation = (n: number, data: Record<string, unknown> = {}): Observation => ({
  type: EventType.SessionStart,
  occurredAt: `2026-12-0${String(n + 1)}T09:00:00.000Z`,
  sourceKey: ['parity', n],
  msg: 'session started',
  session: { sessionId: `s${String(n)}` },
  data,
});

/** Reads only what comes after its cursor, like a real adapter. */
const adapter = (observations: Observation[]): HarnessAdapter => ({
  harness: Harness.ClaudeCode,
  detect: () => Promise.resolve({ installed: true, formats: ['test'], warnings: [] }),
  collect: ({ since }) =>
    Promise.resolve({
      cursor: { next: observations.length },
      observations: observations.slice(Number(since?.['next'] ?? 0)),
    }),
});

/** What `fwcoach run --once` does, wired as main.ts wires it. */
async function runOnce(adapters: HarnessAdapter[], sentAt: Date): Promise<void> {
  const disk = DiskBuffer.open(stateDir, config.bufferMaxBytes, silent);
  const deps: DaemonDeps = {
    config,
    adapters,
    buffer: disk,
    uploader: recordSent(
      new HttpUploader(ingestUrl, new StaticCredentialProvider('dev_TEST'), agentVersion),
      new SentLog(stateDir, () => sentAt),
      silent,
    ),
    logger: silent,
    agentVersion,
    device,
    cursors: FileCursorStore.open(stateDir, silent),
  };
  try {
    await collectOnce(deps, new AbortController().signal);
    await flushOnce(deps, new AbortController().signal);
  } finally {
    disk.close();
  }
}

describe('collector output against what ingest-mock stored', () => {
  it('dry run, show and the stored messages agree field for field', async () => {
    const firstPass = new Date('2026-12-01T10:00:00Z');
    const secondPass = new Date('2026-12-04T10:00:00Z');
    await runOnce([adapter([observation(0)])], firstPass);
    const storedBefore = new Set(store.messages.keys());
    // A new session, one the content policy drops, and another new one.
    const adapters = [
      adapter([observation(0), observation(1), observation(2, { prompt: 'x' }), observation(3)]),
    ];

    const printedByDryRun = formatMessages(
      await dryRun(
        { config, adapters, logger: silent, agentVersion, device },
        new AbortController().signal,
      ),
    );
    await runOnce(adapters, secondPass);
    const printedByShow = formatMessages(new SentLog(stateDir).read(secondPass));

    const stored = [...store.messages.values()].filter((m) => !storedBefore.has(m.msg_id));
    expect(stored).toHaveLength(2);
    expect(printedByShow).toBe(printedByDryRun);
    expect(printedByDryRun.split('\n').map((line) => JSON.parse(line) as unknown)).toStrictEqual(
      stored,
    );
  });
});
