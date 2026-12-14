#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { type DeliveryMessage, encodeBatch } from '@fwcoach/contracts';

import { defaultAdapters } from './adapters/registry.js';
import { devCredentials } from './auth/credential-provider.js';
import { MemoryBuffer } from './buffer/memory-buffer.js';
import { loadConfig } from './config.js';
import {
  collectOnce,
  flushOnce,
  runDaemon,
  type DaemonDeps,
  type DeviceIdentity,
} from './daemon.js';
import { createLogger } from './logger.js';
import { formatMessages, parseDuration, SentLog } from './sent-log.js';
import { HttpUploader } from './upload/uploader.js';

const { version } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string };

/** Local development against ingest-mock with FWCOACH_DEV_TOKEN. */
function localDevice(devToken: string | undefined): DeviceIdentity {
  return {
    id: () => Promise.resolve('dev_LOCAL'),
    // The dev token never expires. Without one there is no credential at all.
    credentialExpiresAt: () =>
      devToken === undefined
        ? Promise.reject(new Error('No FWCOACH_DEV_TOKEN.'))
        : Promise.resolve(null),
  };
}

const usage = `fwcoach ${version}

Usage:
  fwcoach run              Collect and upload every flush interval until stopped.
  fwcoach run --once       One collection pass and one upload, then exit.
  fwcoach run --dry-run    One collection pass. Prints the exact OTLP request that
                           would be sent, and sends nothing.
  fwcoach show --last 24h  Prints what was sent in that time (m, h or d, up to 7d),
                           one message per line.
  fwcoach status           Show which harnesses were found and any warnings.
  fwcoach --version
`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      once: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      last: { type: 'string', default: '24h' },
      version: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.version) return print(version);
  const command = positionals[0];
  if (values.help || command === undefined) return print(usage);

  if (command === 'status') {
    // Status has to work before the collector is configured, so it logs at the default level.
    for (const adapter of defaultAdapters({ logger: createLogger() })) {
      const result = await adapter.detect();
      const found = result.installed ? `found (${result.formats.join(', ')})` : 'not found';
      print(`${adapter.harness}: ${found} ${result.warnings.join('; ')}`.trimEnd());
    }
    return 0;
  }

  if (command !== 'run' && command !== 'show') {
    print(usage);
    return 2;
  }

  const config = loadConfig();
  const logger = createLogger(config.logLevel);

  if (command === 'show') {
    const since = new Date(Date.now() - parseDuration(values.last));
    return printMessages(
      new SentLog(config.stateDir).read(since),
      `Nothing sent in the last ${values.last}.`,
    );
  }

  const deps: DaemonDeps = {
    config,
    adapters: defaultAdapters({ logger }),
    // TODO(AG-1): DiskBuffer for the real daemon. MemoryBuffer loses data on exit.
    buffer: new MemoryBuffer(config.bufferMaxBytes),
    // TODO(AG-1): the Jamf credential flow. There is deliberately no fallback token.
    uploader: new HttpUploader(config.ingestUrl, devCredentials(config.devToken), version),
    logger,
    agentVersion: version,
    // TODO(AG-1): the device ID comes from registration, not a constant.
    device: localDevice(config.devToken),
    // TODO(AG-1): FileCursorStore, together with DiskBuffer. Cursors saved
    // past events that a MemoryBuffer then loses on exit would skip them.
    cursors: new Map(),
  };

  const controller = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.once(sig, () => {
      controller.abort();
    });
  }

  if (values['dry-run']) {
    await collectOnce(deps, controller.signal);
    const events = await deps.buffer.peek({
      maxEvents: Number.MAX_SAFE_INTEGER,
      maxBytes: Number.MAX_SAFE_INTEGER,
    });
    print(JSON.stringify(encodeBatch(events, { agentVersion: version }), null, 2));
    return 0;
  }

  if (values.once) {
    await collectOnce(deps, controller.signal);
    await flushOnce(deps, controller.signal);
    return 0;
  }

  await runDaemon(deps, controller.signal);
  return 0;
}

// The CLI's own output is the product here, so it bypasses the logger.
function print(text: string): number {
  process.stdout.write(`${text}\n`);
  return 0;
}

/** Stdout stays one message per line for piping. The empty case is said on stderr. */
function printMessages(messages: readonly DeliveryMessage[], empty: string): number {
  if (messages.length === 0) {
    process.stderr.write(`${empty}\n`);
    return 0;
  }
  return print(formatMessages(messages));
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`fwcoach: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
