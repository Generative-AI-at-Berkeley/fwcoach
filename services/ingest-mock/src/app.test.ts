import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { encodeBatch, TelemetryEvent } from '@fwcoach/contracts';
import { describe, expect, it } from 'vitest';

import { buildApp, type AppOptions } from './app.js';
import { buildMetricsApp, createMetrics } from './metrics.js';
import { MemoryEventStore } from './store/memory-store.js';
import { StoreKind, StoreUnavailableError } from './store/types.js';

const require = createRequire(import.meta.url);
const event = TelemetryEvent.parse(
  JSON.parse(
    readFileSync(require.resolve('@fwcoach/contracts/fixtures/v2/sessionStart.json'), 'utf8'),
  ),
);
const batch = encodeBatch([event], { agentVersion: '0.1.0' });
const auth = { authorization: 'Bearer dev_TEST' };
// These tests are about the upload path, so their tokens are dev tokens.
// devices/devices.test.ts covers real credentials on /v1/logs.
const build = (options: AppOptions) =>
  buildApp({ devTokens: ['dev_TEST', 'another-device'], ...options });

describe('POST /v1/logs', () => {
  it('stores a replayed batch once', async () => {
    const store = new MemoryEventStore();
    const app = build({ store, logger: false });

    for (let i = 0; i < 2; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/logs',
        headers: auth,
        payload: batch,
      });
      expect(res.statusCode).toBe(200);
    }
    expect(store.messages.size).toBe(1);
  });

  it('rejects a request without a bearer token', async () => {
    const app = build({ store: new MemoryEventStore(), logger: false });
    const res = await app.inject({ method: 'POST', url: '/v1/logs', payload: batch });
    expect(res.statusCode).toBe(401);
  });

  it('reports bad records as partial success and keeps the good ones', async () => {
    const store = new MemoryEventStore();
    const app = build({ store, logger: false });
    const bad = structuredClone(batch);
    bad.resourceLogs[0]!.scopeLogs[0]!.logRecords.push({
      timeUnixNano: '0',
      body: { bytesValue: Buffer.from('{}').toString('base64') },
    });

    const res = await app.inject({ method: 'POST', url: '/v1/logs', headers: auth, payload: bad });
    expect(res.json()).toMatchObject({ partialSuccess: { rejectedLogRecords: 1 } });
    expect(store.messages.size).toBe(1);
  });
});

describe('ingest observability', () => {
  it('keeps the bearer token and the event body out of the logs', async () => {
    const lines: string[] = [];
    const app = build({
      store: new MemoryEventStore(),
      logStream: { write: (line) => void lines.push(line) },
    });
    // A real credential, so the registration and the upload both log.
    const registration = 'jamf-SECRET-registration';
    const registered = await app.inject({
      method: 'POST',
      url: '/v1/devices/register',
      headers: { authorization: `Bearer ${registration}` },
      payload: {},
    });
    const token = registered.json<{ credential: string }>().credential;
    const res = await app.inject({
      method: 'POST',
      url: '/v1/logs',
      headers: { authorization: `Bearer ${token}` },
      payload: batch,
    });
    expect(res.statusCode).toBe(200);
    app.log.info({ headers: { authorization: `Bearer ${token}` }, body: batch }, 'direct');

    const output = lines.join('');
    expect(output).toContain('batch stored');
    expect(output).toContain('device registered');
    expect(output).not.toContain(token);
    expect(output).not.toContain(token.split('.')[2]);
    expect(output).not.toContain(registration);
    const encoded = batch.resourceLogs[0]!.scopeLogs[0]!.logRecords[0]!.body.bytesValue;
    expect(output).not.toContain(encoded.slice(0, 24));
    expect(output).not.toContain(event.event_id);
  });

  it('logs one line per batch with the device, counts and duration', async () => {
    const lines: string[] = [];
    const app = build({
      store: new MemoryEventStore(),
      logStream: { write: (line) => void lines.push(line) },
    });
    await app.inject({ method: 'POST', url: '/v1/logs', headers: auth, payload: batch });

    const stored = lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l['msg'] === 'batch stored');
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      inserted: 1,
      duplicates: 0,
      rejected: 0,
    });
    expect(stored[0]?.['deviceId']).toMatch(/^dev_/);
    expect(stored[0]?.['durationMs']).toEqual(expect.any(Number));
  });

  it('counts accepted, duplicate and rejected records, and returns the request ID', async () => {
    const metrics = createMetrics();
    const app = build({ store: new MemoryEventStore(), logger: false, metrics });
    const bad = structuredClone(batch);
    bad.resourceLogs[0]!.scopeLogs[0]!.logRecords.push({
      timeUnixNano: '0',
      body: { bytesValue: Buffer.from('{}').toString('base64') },
    });
    await app.inject({ method: 'POST', url: '/v1/logs', headers: auth, payload: batch });
    await app.inject({ method: 'POST', url: '/v1/logs', headers: auth, payload: bad });
    const unauthorized = await app.inject({ method: 'POST', url: '/v1/logs', payload: batch });
    expect(unauthorized.json()).toMatchObject({
      status: 401,
      requestId: unauthorized.headers['x-request-id'],
    });
    expect((await app.inject('/metrics')).statusCode).toBe(404);

    const text = (await buildMetricsApp(metrics.registry).inject('/metrics')).body;
    expect(text).toContain('fwcoach_ingest_records_total{outcome="accepted"} 1');
    expect(text).toContain('fwcoach_ingest_records_total{outcome="duplicate"} 1');
    expect(text).toContain('fwcoach_ingest_records_total{outcome="rejected"} 1');
    expect(text).toContain(
      'http_server_request_duration_seconds_count{method="POST",route="/v1/logs",status_code="401"} 1',
    );
  });
});

describe('errors and probes', () => {
  it('is ready', async () => {
    const app = build({ store: new MemoryEventStore(), logger: false });
    expect((await app.inject('/readyz')).json()).toEqual({ status: 'ok', store: 'memory' });
  });

  it('answers an unknown route with a 404 problem', async () => {
    const app = build({ store: new MemoryEventStore(), logger: false });
    const res = await app.inject('/v1/traces');
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.json()).toMatchObject({
      type: 'about:blank',
      title: 'Not Found',
      status: 404,
      requestId: res.headers['x-request-id'],
    });
  });

  it('answers malformed JSON with a 400 problem', async () => {
    const app = build({ store: new MemoryEventStore(), logger: false });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/logs',
      headers: { ...auth, 'content-type': 'application/json' },
      payload: '{not json',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      status: 400,
      title: 'Bad Request',
      requestId: res.headers['x-request-id'],
    });
  });

  it('hides the message when the store fails', async () => {
    const store = {
      kind: StoreKind.Postgres,
      store: () => Promise.reject(new Error('syntax error at or near db-internal')),
      ready: () => Promise.resolve(true),
    };
    const app = build({ store, logger: false });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/logs',
      headers: auth,
      payload: batch,
    });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('db-internal');
    expect(res.json()).toMatchObject({
      status: 500,
      title: 'Internal Server Error',
      requestId: res.headers['x-request-id'],
    });
  });

  it('answers 503 with Retry-After when the store is down, so the collector keeps the batch', async () => {
    const store = {
      kind: StoreKind.Postgres,
      store: () =>
        Promise.reject(
          new StoreUnavailableError({ cause: new Error('connect ECONNREFUSED db-internal') }),
        ),
      ready: () => Promise.resolve(false),
    };
    const app = build({ store, logger: false });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/logs',
      headers: auth,
      payload: batch,
    });
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).not.toContain('db-internal');
  });

  it('rejects a record dated outside the window and still stores the rest of the batch', async () => {
    const store = new MemoryEventStore();
    // The fixture is dated 2026-10-07, inside the window from this clock.
    const app = build({ store, logger: false, now: () => new Date('2026-12-06T12:00:00Z') });
    const future = {
      ...event,
      event_id: '11111111-1111-4111-8111-111111111111',
      occurred_at: '2100-01-01T00:00:00Z',
    };
    const res = await app.inject({
      method: 'POST',
      url: '/v1/logs',
      headers: auth,
      payload: encodeBatch([event, future], { agentVersion: '0.1.0' }),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      partialSuccess: {
        rejectedLogRecords: 1,
        errorMessage:
          'record 1: occurred_at is outside the accepted window (13 months back to 1 day ahead)',
      },
    });
    expect(store.messages.size).toBe(1);
  });

  it('answers 429 with Retry-After once a device spends its burst, and stores nothing from that request', async () => {
    const store = new MemoryEventStore();
    const at = new Date('2026-12-06T12:00:00Z');
    const app = build({
      store,
      logger: false,
      now: () => at,
      limits: { ratePerMinute: 6, rateBurst: 1, maxRecordBytes: 65_536 },
    });
    const first = await app.inject({
      method: 'POST',
      url: '/v1/logs',
      headers: auth,
      payload: batch,
    });
    expect(first.statusCode).toBe(200);
    const fresh = encodeBatch([{ ...event, event_id: '22222222-2222-4222-8222-222222222222' }], {
      agentVersion: '0.1.0',
    });
    const limited = await app.inject({
      method: 'POST',
      url: '/v1/logs',
      headers: auth,
      payload: fresh,
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBe('10');
    expect(store.messages.size).toBe(1);
    // Another device is not affected.
    const other = await app.inject({
      method: 'POST',
      url: '/v1/logs',
      headers: { authorization: 'Bearer another-device' },
      payload: fresh,
    });
    expect(other.statusCode).toBe(200);
  });

  it('rejects a record over the size limit as too large and stores the rest of the batch', async () => {
    const store = new MemoryEventStore();
    const app = build({
      store,
      logger: false,
      now: () => new Date('2026-12-06T12:00:00Z'),
      limits: { ratePerMinute: 6, rateBurst: 20, maxRecordBytes: 4_000 },
    });
    const big = {
      ...event,
      event_id: '33333333-3333-4333-8333-333333333333',
      msg: 'x'.repeat(5_000),
    };
    const res = await app.inject({
      method: 'POST',
      url: '/v1/logs',
      headers: auth,
      payload: encodeBatch([event, big], { agentVersion: '0.1.0' }),
    });
    expect(res.json()).toEqual({
      partialSuccess: {
        rejectedLogRecords: 1,
        errorMessage: 'record 1: record is larger than 4000 bytes',
      },
    });
    expect(store.messages.size).toBe(1);
  });

  it('reports not ready when the store is down', async () => {
    const store = {
      kind: StoreKind.Postgres,
      store: () => Promise.reject(new Error('unused')),
      ready: () => Promise.resolve(false),
    };
    const res = await build({ store, logger: false }).inject('/readyz');
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'unavailable', store: 'postgres' });
  });

  it('sets server timeouts from config', () => {
    const app = build({
      store: new MemoryEventStore(),
      logger: false,
      timeouts: { requestTimeoutMs: 1000, connectionTimeoutMs: 2000, keepAliveTimeoutMs: 3000 },
    });
    expect(app.server.requestTimeout).toBe(1000);
    expect(app.server.timeout).toBe(2000);
    expect(app.server.keepAliveTimeout).toBe(3000);
  });
});
