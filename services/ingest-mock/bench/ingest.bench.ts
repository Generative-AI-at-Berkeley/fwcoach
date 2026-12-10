/**
 * BE-1 acceptance criterion 8: a 500-event batch is acknowledged in under
 * 200 ms p95 on a laptop Postgres, with autocannon at 20 concurrent devices.
 *
 *   pnpm --filter @fwcoach/ingest-mock bench
 *
 * Each connection is one registered device sending fresh 500-event batches
 * back to back, as fast as ingest answers. That is far above any real
 * device's rate, so run ingest-mock with the rate limit raised (the runbook
 * shows how), or most answers are 429. Exits 1 over budget or on any answer
 * but a clean 200. See docs/runbooks/ingest-load.md.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createHistogram } from 'node:perf_hooks';

import {
  DEVICE_REGISTER_PATH,
  DeviceRegistration,
  encodeBatch,
  OTLP_LOGS_PATH,
  TelemetryEvent,
} from '@fwcoach/contracts';
import autocannon from 'autocannon';

import { loadBenchConfig } from './config.js';

const say = (line: string) => process.stdout.write(`${line}\n`);

const require = createRequire(import.meta.url);
const template = TelemetryEvent.parse(
  JSON.parse(
    readFileSync(require.resolve('@fwcoach/contracts/fixtures/v2/sessionStart.json'), 'utf8'),
  ),
);

/** A batch no device has sent before, dated now so it is inside the window. */
function freshBatch(size: number): string {
  const occurredAt = new Date().toISOString();
  const events = Array.from({ length: size }, () => ({
    ...template,
    event_id: randomUUID(),
    occurred_at: occurredAt,
  }));
  return JSON.stringify(encodeBatch(events, { agentVersion: 'bench' }));
}

async function register(ingestUrl: string, runId: string, device: number): Promise<string> {
  const res = await fetch(`${ingestUrl}${DEVICE_REGISTER_PATH}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer bench-registration-${runId}-${String(device)}`,
      'content-type': 'application/json',
    },
    body: '{}',
  });
  if (!res.ok) {
    throw new Error(
      `Registering a device at ${ingestUrl} answered ${String(res.status)}. Start ingest-mock first.`,
    );
  }
  return DeviceRegistration.parse(await res.json()).credential;
}

async function main(): Promise<void> {
  const config = loadBenchConfig();
  const runId = randomUUID();
  const credentials = await Promise.all(
    Array.from({ length: config.devices }, (_, i) => register(config.ingestUrl, runId, i)),
  );
  say(`ingest bench against ${config.ingestUrl}${OTLP_LOGS_PATH}`);
  say(
    `  ${String(config.devices)} devices, ${String(config.batchSize)}-event batches, ${String(config.durationSeconds)} s, ${config.rate === undefined ? 'closed loop' : `${String(config.rate)} batches/s`}`,
  );

  // autocannon reports p90, p97.5 and p99 but not p95, so record every
  // response time here as well, in microseconds.
  const latency = createHistogram();
  let nextDevice = 0;
  const options: autocannon.Options = {
    url: config.ingestUrl,
    connections: config.devices,
    duration: config.durationSeconds,
    ...(config.rate !== undefined && { overallRate: config.rate }),
    requests: [
      {
        method: 'POST',
        path: OTLP_LOGS_PATH,
        // Each connection's context is its own, so it keeps one device.
        setupRequest: (request, context: { device?: number }) => {
          context.device ??= nextDevice++ % config.devices;
          return {
            ...request,
            headers: {
              authorization: `Bearer ${credentials[context.device] ?? ''}`,
              'content-type': 'application/json',
            },
            body: freshBatch(config.batchSize),
          };
        },
      },
    ],
  };
  const result = await new Promise<autocannon.Result>((resolve, reject) => {
    const instance = autocannon(options, (err, res) => {
      if (err) reject(err instanceof Error ? err : new Error(String(err)));
      else resolve(res);
    });
    // @types/autocannon types this event's listener loosely; the arguments are
    // (client, statusCode, resBytes, responseTime in ms).
    instance.on('response', (...args: unknown[]) => {
      const responseTimeMs = Number(args[3]);
      latency.record(Math.max(1, Math.round(responseTimeMs * 1000)));
    });
  });

  const p = (q: number) => latency.percentile(q) / 1000;
  const p95 = p(95);
  const events = result.requests.total * config.batchSize;
  say(
    `  ${String(result.requests.total)} batches (${String(events)} events) in ${String(result.duration)} s, ${result.requests.average.toFixed(1)} batches/s`,
  );
  say(
    `  p50 ${p(50).toFixed(1)} ms, p95 ${p95.toFixed(1)} ms, p99 ${p(99).toFixed(1)} ms, max ${(latency.max / 1000).toFixed(1)} ms`,
  );
  say(
    `  non-2xx ${String(result.non2xx)}, errors ${String(result.errors)}, timeouts ${String(result.timeouts)}`,
  );

  const misses: string[] = [];
  if (p95 >= config.p95BudgetMs) {
    misses.push(`p95 ${p95.toFixed(1)} ms is over ${String(config.p95BudgetMs)} ms`);
  }
  if (result.non2xx > 0 || result.errors > 0 || result.timeouts > 0) {
    misses.push('some batches were not answered 200. 429s mean the rate limit was not raised.');
  }
  if (misses.length > 0) {
    say(`Over budget:\n${misses.map((m) => `  ${m}`).join('\n')}`);
    process.exitCode = 1;
  } else {
    say('Within budget.');
  }
}

await main();
