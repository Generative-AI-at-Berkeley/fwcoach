#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import type { DeliveryMessage } from '@fwcoach/contracts';

import { defaultAdapters } from './adapters/registry.js';
import { devCredentials } from './auth/credential-provider.js';
import { JamfCredentialProvider, readDeviceId } from './auth/jamf-credential-provider.js';
import { DiskBuffer } from './buffer/disk-buffer.js';
import { loadConfig } from './config.js';
import { FileCursorStore } from './cursors.js';
import {
  collectOnce,
  flushOnce,
  runDaemon,
  type DaemonDeps,
  type DeviceIdentity,
} from './daemon.js';
import { dryRun } from './dry-run.js';
import { createLogger } from './logger.js';
import { loadKnownCatalog } from './policy/known-catalog.js';
import { formatMessages, parseDuration, recordSent, SentLog } from './sent-log.js';
import { skillsCommand } from './skills/command.js';
import { HttpUploader } from './upload/uploader.js';

const { version } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string };

/** Local development against ingest-mock with FWCOACH_DEV_TOKEN, and dry runs. */
function localDevice(devToken: string | undefined, id = 'dev_LOCAL'): DeviceIdentity {
  return {
    id: () => Promise.resolve(id),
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
  fwcoach run --dry-run    Prints what run --once would send now, one message per
                           line, and sends and writes nothing. Before the device
                           registers, device_id shows as dev_LOCAL.
  fwcoach show --last 24h  Prints what was sent in that time (m, h or d, up to 7d),
                           one message per line, in the same form as --dry-run.
  fwcoach status           Show which harnesses were found and any warnings.
  fwcoach skills [--repo <path>]...
                           Installed skills, the ones you use most and the ones
                           you never use. Offline: reads only this machine. The
                           current folder counts as a repo; add more with --repo.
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
      repo: { type: 'string', multiple: true },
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

  if (command === 'skills') {
    const controller = new AbortController();
    const roots = [process.cwd(), ...(values.repo ?? [])];
    // Offline and run by hand, so no config is loaded. Warnings go to stderr.
    const logger = createLogger();
    return print(await skillsCommand({ workspaceRoots: roots, signal: controller.signal, logger }));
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

  // Once per process: a new catalog arrives with a new package, which restarts the daemon.
  const catalog = loadKnownCatalog(config.catalogPath, logger);
  const controller = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.once(sig, () => {
      controller.abort();
    });
  }

  // A dry run leaves no trace: nothing buffered on disk, no cursor moved and
  // no registration, so the next real run sends everything it printed.
  if (values['dry-run']) {
    const registered =
      config.registrationCredentialPath === undefined ? null : readDeviceId(config.stateDir);
    const device = localDevice(config.devToken, registered ?? undefined);
    const messages = await dryRun(
      {
        config,
        adapters: defaultAdapters({ logger, device }),
        logger,
        agentVersion: version,
        device,
        catalog,
      },
      controller.signal,
    );
    return printMessages(messages, 'Nothing to send.');
  }

  const jamf =
    config.registrationCredentialPath === undefined
      ? null
      : new JamfCredentialProvider({
          baseUrl: config.ingestUrl,
          registerPath: config.registerPath,
          rotatePath: config.rotatePath,
          registrationCredentialPath: config.registrationCredentialPath,
          stateDir: config.stateDir,
          logger,
        });
  const disk = DiskBuffer.open(config.stateDir, config.bufferMaxBytes, logger);
  const device = jamf === null ? localDevice(config.devToken) : jamfDevice(jamf);
  const deps: DaemonDeps = {
    config,
    // The device goes to the inventory adapters too: their event IDs include its ID.
    adapters: defaultAdapters({ logger, device }),
    buffer: disk,
    uploader: recordSent(
      new HttpUploader(config.ingestUrl, jamf ?? devCredentials(config.devToken), version),
      new SentLog(config.stateDir),
      logger,
    ),
    logger,
    agentVersion: version,
    device,
    cursors: FileCursorStore.open(config.stateDir, logger),
    catalog,
  };

  try {
    if (values.once) {
      await collectOnce(deps, controller.signal);
      await flushOnce(deps, controller.signal);
      return 0;
    }

    await runDaemon(deps, controller.signal);
    return 0;
  } finally {
    disk.close();
  }
}

/** Registering again can change the device ID, so it is read from the provider each time. */
function jamfDevice(jamf: JamfCredentialProvider): DeviceIdentity {
  return {
    id: () => jamf.deviceId(),
    credentialExpiresAt: async () => (await jamf.current()).expiresAt,
  };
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
