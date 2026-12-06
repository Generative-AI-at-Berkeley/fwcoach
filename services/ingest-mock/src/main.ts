import pg from 'pg';
import { collectDefaultMetrics } from 'prom-client';

import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { buildMetricsApp, createMetrics } from './metrics.js';
import { handleShutdown } from './shutdown.js';
import { MemoryEventStore } from './store/memory-store.js';
import { PostgresEventStore } from './store/postgres-store.js';

const config = loadConfig();
const metrics = createMetrics();
collectDefaultMetrics({ register: metrics.registry });

// Postgres when configured (compose, CI's e2e), memory otherwise. A pool that
// cannot connect fails fast, so a down database becomes a 503 the collector
// retries instead of a request that hangs until the server timeout.
const pool = config.databaseUrl
  ? new pg.Pool({ connectionString: config.databaseUrl, connectionTimeoutMillis: 5_000 })
  : undefined;
const store = pool ? new PostgresEventStore(pool) : new MemoryEventStore();
const app = buildApp({ store, metrics, timeouts: config.timeouts });
const metricsApp = buildMetricsApp(metrics.registry);

handleShutdown({
  app,
  metricsApp,
  ...(pool && { cleanup: () => pool.end() }),
  deadlineMs: config.shutdownTimeoutMs,
});

await metricsApp.listen({ port: config.metricsPort, host: config.metricsHost });
await app.listen({ port: config.port, host: '0.0.0.0' });
