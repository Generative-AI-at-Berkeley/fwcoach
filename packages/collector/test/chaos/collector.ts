// The collector process the chaos test kills. It wires the real daemon loop,
// DiskBuffer, cursor store and HttpUploader the way main.ts does, with the
// synthetic adapter in place of the harness adapters. It writes "collect" to
// stdout at the start of every collection pass.
import { DiskBuffer } from '../../src/buffer/disk-buffer.js';
import { devCredentials } from '../../src/auth/credential-provider.js';
import { loadConfig } from '../../src/config.js';
import { FileCursorStore } from '../../src/cursors.js';
import { runDaemon } from '../../src/daemon.js';
import { createLogger } from '../../src/logger.js';
import { HttpUploader } from '../../src/upload/uploader.js';
import { ChaosSourceAdapter } from './source.js';

const [ingestUrl, stateDir, sourcePath] = process.argv.slice(2);
if (ingestUrl === undefined || stateDir === undefined || sourcePath === undefined) {
  throw new Error('Usage: collector.ts <ingestUrl> <stateDir> <sourceFile>');
}

const config = loadConfig({
  FWCOACH_INGEST_URL: ingestUrl,
  FWCOACH_STATE_DIR: stateDir,
  FWCOACH_FLUSH_INTERVAL_SECONDS: '1',
  FWCOACH_LOG_LEVEL: 'warn',
  FWCOACH_DEV_TOKEN: 'chaos-synthetic',
});
const logger = createLogger(config.logLevel);
const agentVersion = '0.0.0-chaos';
const buffer = DiskBuffer.open(config.stateDir, config.bufferMaxBytes, logger);
const controller = new AbortController();
process.once('SIGTERM', () => {
  controller.abort();
});

try {
  await runDaemon(
    {
      config,
      adapters: [
        new ChaosSourceAdapter(sourcePath, () => {
          process.stdout.write('collect\n');
        }),
      ],
      buffer,
      uploader: new HttpUploader(config.ingestUrl, devCredentials(config.devToken), agentVersion),
      logger,
      agentVersion,
      device: {
        id: () => Promise.resolve('dev_CHAOS'),
        credentialExpiresAt: () => Promise.resolve(null),
      },
      cursors: FileCursorStore.open(config.stateDir, logger),
    },
    controller.signal,
  );
} finally {
  buffer.close();
}
