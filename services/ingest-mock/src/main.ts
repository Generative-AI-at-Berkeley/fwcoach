import { collectDefaultMetrics } from 'prom-client';

import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { MemoryDeviceRegistry } from './devices/memory-registry.js';
import { PostgresDeviceRegistry } from './devices/postgres-registry.js';
import { buildMetricsApp, createMetrics } from './metrics.js';
import { handleShutdown } from './shutdown.js';
import { MemoryEventStore } from './store/memory-store.js';
import { createPool } from './store/pool.js';
import { PostgresEventStore } from './store/postgres-store.js';

const config = loadConfig();
const metrics = createMetrics();
collectDefaultMetrics({ register: metrics.registry });

// Postgres when configured (compose, CI's e2e), memory otherwise. The pool
// logs through the app's logger. The closure reads `app` only when a
// connection drops, which is after startup, so the app exists by then.
const pool = config.databaseUrl
  ? createPool(config.databaseUrl, {
      warn: (obj, msg) => {
        app.log.warn(obj, msg);
      },
    })
  : undefined;
const store = pool ? new PostgresEventStore(pool) : new MemoryEventStore();
const devices = pool
  ? new PostgresDeviceRegistry(pool, config.credentials)
  : new MemoryDeviceRegistry(config.credentials);
const app = buildApp({
  store,
  devices,
  metrics,
  timeouts: config.timeouts,
  limits: config.limits,
  devTokens: config.devTokens,
});
const metricsApp = buildMetricsApp(metrics.registry);

handleShutdown({
  app,
  metricsApp,
  ...(pool && { cleanup: () => pool.end() }),
  deadlineMs: config.shutdownTimeoutMs,
});

await metricsApp.listen({ port: config.metricsPort, host: config.metricsHost });
await app.listen({ port: config.port, host: '0.0.0.0' });
