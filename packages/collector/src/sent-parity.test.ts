import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  decodeBatch,
  type DeliveryMessage,
  EventType,
  Harness,
  OtlpLogsRequest,
} from '@fwcoach/contracts';
import { afterAll, describe, expect, it } from 'vitest';

import type { HarnessAdapter, Observation } from './adapters/types.js';
import { StaticCredentialProvider } from './auth/credential-provider.js';
import { DiskBuffer } from './buffer/disk-buffer.js';
import { CollectorConfig } from './config.js';
import { FileCursorStore } from './cursors.js';
import { collectOnce, flushOnce, type DaemonDeps } from './daemon.js';
import { dryRun } from './dry-run.js';
import { createLogger } from './logger.js';
import { formatMessages, recordSent, SentLog } from './sent-log.js';
import { HttpUploader } from './upload/uploader.js';

/**
 * Issue 10, AC5: `--dry-run` output and `fwcoach show` match what ingest
 * stored, field for field. The collector cannot import services, so this
 * stub stores what ingest-mock's POST /v1/logs stores: the body parsed with
 * `OtlpLogsRequest`, then the messages `decodeBatch` accepts, both from
 * contracts. It skips the mock's auth and occurred_at window, which decide
 * whether a message is kept, not what it holds.
 */
const stored = new Map<string, DeliveryMessage>();
const server = createServer((req, res) => {
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (chunk: string) => (body += chunk));
  req.on('end', () => {
    for (const r of decodeBatch(OtlpLogsRequest.parse(JSON.parse(body)))) {
      if (r.ok) stored.set(r.message.msg_id, r.message);
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
});
await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
afterAll(
  () =>
    new Promise<void>((done) => {
      server.close(() => {
        done();
      });
    }),
);
const ingestUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;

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

describe('collector output against what ingest stored', () => {
  it('dry run, show and the stored messages agree field for field', async () => {
    const firstPass = new Date('2026-12-01T10:00:00Z');
    const secondPass = new Date('2026-12-04T10:00:00Z');
    await runOnce([adapter([observation(0)])], firstPass);
    const storedBefore = new Set(stored.keys());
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
    const printedByShow = formatMessages(new SentLog(stateDir, () => secondPass).read(secondPass));

    const storedNow = [...stored.values()].filter((m) => !storedBefore.has(m.msg_id));
    expect(storedNow).toHaveLength(2);
    expect(printedByShow).toBe(printedByDryRun);
    expect(printedByDryRun.split('\n').map((line) => JSON.parse(line) as unknown)).toStrictEqual(
      storedNow,
    );
  });
});
