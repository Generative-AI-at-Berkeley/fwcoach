// The collector daemon wired the way `fwcoach run` wires it (src/main.ts), with
// one difference: a synthetic harness that is always busy, because the real
// adapters are still stubs that find nothing. Used by the resource soak
// (main.ts here) and by the stateDir watch test. Configured only through
// FWCOACH_* variables, like the real collector.
//
// It imports the collector by package name, so plain `node` runs it against the
// built dist/ (what ships), while tsx with the @fwcoach/source condition runs
// it against src/. The soak strips the types itself and gives plain node the
// result on stdin: tsx adds a loader thread that costs about 30 MB and wakes
// the process every second or so, and Node's own type stripping loads a
// WebAssembly compiler that costs 24 MB and fails under --jitless. Neither is
// in the shipped collector, so neither belongs in its measurement.
import { EventType, Harness } from '@fwcoach/contracts';

import {
  createLogger,
  devCredentials,
  DiskBuffer,
  FileCursorStore,
  HttpUploader,
  loadConfig,
  recordSent,
  runDaemon,
  SentLog,
  type HarnessAdapter,
  type Observation,
} from '@fwcoach/collector';

/**
 * Tool calls per second from the synthetic harness. A heavy agent session
 * makes a few tool calls a second, so this is several busy sessions at once.
 */
const OBSERVATIONS_PER_SECOND = 20;

// Not read from package.json: on stdin there is no file to find it relative to.
const version = '0.0.0-soak';

const config = loadConfig();
const logger = createLogger(config.logLevel);
const perPass = OBSERVATIONS_PER_SECOND * config.flushIntervalSeconds;

let passes = 0;
const busy: HarnessAdapter = {
  harness: Harness.ClaudeCode,
  detect: () => Promise.resolve({ installed: true, formats: ['synthetic'], warnings: [] }),
  collect: ({ since }) => {
    // One line per pass on stdout, so the soak can count daemon wakeups
    // directly and compare them with what the OS reports.
    process.stdout.write(`pass ${String(++passes)}\n`);
    const from = typeof since?.['next'] === 'number' ? since['next'] : 0;
    const occurredAt = new Date().toISOString();
    const observations: Observation[] = [];
    for (let n = from; n < from + perPass; n++) {
      observations.push({
        type: EventType.PostToolUse,
        occurredAt,
        sourceKey: ['soak-session', n],
        msg: 'tool used',
        session: { sessionId: `soak-session-${String(Math.floor(n / 1000))}` },
        model: { name: 'default' },
        repoName: 'example-repo',
        data: {
          artifacts: [{ bu: 'example-team', name: 'example-skill', type: 'skill', version: '1.0' }],
          tool: { name: 'Read', duration_ms: n % 500 },
        },
      });
    }
    return Promise.resolve({ observations, cursor: { next: from + perPass } });
  },
};

const buffer = DiskBuffer.open(config.stateDir, config.bufferMaxBytes, logger);
const controller = new AbortController();
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => {
    controller.abort();
  });
}
try {
  await runDaemon(
    {
      config,
      adapters: [busy],
      buffer,
      uploader: recordSent(
        new HttpUploader(config.ingestUrl, devCredentials(config.devToken), version),
        new SentLog(config.stateDir),
        logger,
      ),
      logger,
      agentVersion: version,
      device: {
        id: () => Promise.resolve('dev_SOAK'),
        credentialExpiresAt: () => Promise.resolve(null),
      },
      cursors: FileCursorStore.open(config.stateDir, logger),
    },
    controller.signal,
  );
} finally {
  buffer.close();
}
