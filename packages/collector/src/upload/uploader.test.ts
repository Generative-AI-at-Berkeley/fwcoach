import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';

import { TelemetryEvent } from '@fwcoach/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { StaticCredentialProvider, type CredentialProvider } from '../auth/credential-provider.js';
import { HttpUploader, retryAfterMs } from './uploader.js';

const require = createRequire(import.meta.url);
const event = TelemetryEvent.parse(
  JSON.parse(
    readFileSync(require.resolve('@fwcoach/contracts/fixtures/v2/sessionStart.json'), 'utf8'),
  ),
);

interface Seen {
  path: string | undefined;
  authorization: string | undefined;
  body: string;
}

type Handler = (seen: Seen, res: ServerResponse) => void;

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

/** A stub ingest that answers each request with the next handler in turn. */
async function stub(...handlers: Handler[]): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => (body += chunk));
    req.on('end', () => {
      const entry = { path: req.url, authorization: req.headers.authorization, body };
      seen.push(entry);
      const handler = handlers[Math.min(seen.length, handlers.length) - 1];
      handler?.(entry, res);
    });
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  closers.push(
    () =>
      new Promise((done) =>
        server.close(() => {
          done();
        }),
      ),
  );
  return { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, seen };
}

/**
 * A stub ingest that destroys the socket, without reading or answering, when
 * a request's declared body is over `limitBytes`. That is how a proxy's 413
 * often reaches a client that is still writing a large body.
 */
async function resetAbove(limitBytes: number): Promise<string> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (Number(req.headers['content-length']) > limitBytes) {
      req.socket.destroy();
      return;
    }
    req.resume();
    req.on('end', () => res.end('{}'));
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  closers.push(
    () =>
      new Promise((done) =>
        server.close(() => {
          done();
        }),
      ),
  );
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

/** Enough copies of the fixture to encode to well over 64 KiB. */
const largeBatch = Array.from({ length: 500 }, () => event);

const reply =
  (status: number, body: unknown = {}, headers: Record<string, string> = {}): Handler =>
  (_seen, res) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };

/** Never answers, so the client's timeout decides. */
const hang: Handler = () => undefined;

/** Resets the connection (TCP RST) without a response. */
const reset: Handler = (_seen, res) => {
  res.socket?.resetAndDestroy();
};

/** Drops the connection without a response. */
const drop: Handler = (_seen, res) => {
  res.socket?.destroy();
};

const uploader = (
  url: string,
  credentials: CredentialProvider = new StaticCredentialProvider('t1'),
  timeoutMs?: number,
) => new HttpUploader(url, credentials, '0.1.0', timeoutMs);

const failingCredentials = (failing: 'current' | 'invalidate'): CredentialProvider => ({
  current: () =>
    failing === 'current'
      ? Promise.reject(new TypeError('fetch failed'))
      : Promise.resolve({ token: 't1', expiresAt: new Date(8.64e15) }),
  invalidate: () => Promise.reject(new TypeError('fetch failed')),
});

describe('HttpUploader', () => {
  it.each([
    ['accepted', reply(200), { kind: 'accepted' }],
    ['accepted on 202', reply(202), { kind: 'accepted' }],
    [
      'accepted on a non-JSON 200',
      (_seen: Seen, res: ServerResponse) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok');
      },
      { kind: 'accepted' },
    ],
    [
      'partial when rejectedLogRecords is an int64 string',
      reply(200, { partialSuccess: { rejectedLogRecords: '3' } }),
      { kind: 'partial', rejectedCount: 3, errorMessage: '' },
    ],
    [
      'partial',
      reply(200, { partialSuccess: { rejectedLogRecords: 1, errorMessage: 'record 0: bad' } }),
      { kind: 'partial', rejectedCount: 1, errorMessage: 'record 0: bad' },
    ],
    [
      'rejected_request',
      reply(400, { detail: 'Body is not an OTLP JSON logs request.' }),
      { kind: 'rejected_request', reason: 'Body is not an OTLP JSON logs request.' },
    ],
    [
      'rejected_request on 422',
      reply(422, { detail: 'Unknown event type.' }),
      { kind: 'rejected_request', reason: 'Unknown event type.' },
    ],
    [
      'rejected_request on 422 with no detail',
      reply(422),
      { kind: 'rejected_request', reason: 'HTTP 422' },
    ],
    ['too_large', reply(413), { kind: 'too_large', confirmed: true }],
    [
      'rate_limited',
      reply(429, {}, { 'retry-after': '120' }),
      { kind: 'rate_limited', retryAfterMs: 120_000 },
    ],
    ['retryable on 5xx', reply(503), { kind: 'retryable', reason: 'HTTP 503' }],
    ['retryable on 408', reply(408), { kind: 'retryable', reason: 'HTTP 408' }],
    [
      'retryable with a minimum wait on 503 with Retry-After',
      reply(503, {}, { 'retry-after': '5' }),
      { kind: 'retryable', reason: 'HTTP 503', retryAfterMs: 5_000 },
    ],
    [
      'retryable with a minimum wait on 403 with Retry-After',
      reply(403, {}, { 'retry-after': '30' }),
      { kind: 'retryable', reason: 'HTTP 403', retryAfterMs: 30_000 },
    ],
    ['retryable on 403', reply(403), { kind: 'retryable', reason: 'HTTP 403' }],
    ['retryable on 404', reply(404), { kind: 'retryable', reason: 'HTTP 404' }],
    ['retryable on 415', reply(415), { kind: 'retryable', reason: 'HTTP 415' }],
  ])('maps the response to %s', async (_name, handler, expected) => {
    const { url } = await stub(handler);
    expect(await uploader(url).upload([event])).toEqual(expected);
  });

  it('reports a refused connection as retryable', async () => {
    const { url } = await stub(reply(200));
    await Promise.all(closers.splice(0).map((close) => close()));
    expect(await uploader(url).upload([event])).toEqual({
      kind: 'retryable',
      reason: 'ECONNREFUSED',
    });
  });

  it('treats a reset while sending a large body as too_large, so the daemon splits it', async () => {
    const url = await resetAbove(64 * 1024);
    expect(await uploader(url).upload(largeBatch)).toEqual({ kind: 'too_large', confirmed: false });
  });

  it('reports a reset on a small body as retryable', async () => {
    const { url } = await stub(reset);
    expect(await uploader(url).upload([event])).toEqual({
      kind: 'retryable',
      reason: 'ECONNRESET',
    });
  });

  it('reports a close without a response after a large body as retryable', async () => {
    // The server read the whole body, so the close says nothing about its size.
    const { url } = await stub(drop);
    expect(await uploader(url).upload(largeBatch)).toEqual({
      kind: 'retryable',
      reason: 'ECONNRESET',
    });
  });

  it('reports a refused connection as retryable even for a large body', async () => {
    const { url } = await stub(reply(200));
    await Promise.all(closers.splice(0).map((close) => close()));
    expect(await uploader(url).upload(largeBatch)).toEqual({
      kind: 'retryable',
      reason: 'ECONNREFUSED',
    });
  });

  it('reports a request that outlives the timeout as retryable', async () => {
    const { url } = await stub(hang);
    expect(await uploader(url, undefined, 50).upload([event])).toEqual({
      kind: 'retryable',
      reason: 'TimeoutError',
    });
  });

  it('keeps the path prefix on ingestUrl', async () => {
    const { url, seen } = await stub(reply(200));
    await uploader(`${url}/telemetry`).upload([event]);
    expect(seen[0]?.path).toBe('/telemetry/v1/logs');
  });

  it('reports a credential that cannot be fetched as retryable', async () => {
    const { url, seen } = await stub(reply(200));
    expect(await uploader(url, failingCredentials('current')).upload([event])).toEqual({
      kind: 'retryable',
      reason: 'credential unavailable: TypeError',
    });
    expect(seen).toHaveLength(0);
  });

  it('reports a failed credential refresh after a 401 as retryable', async () => {
    const { url, seen } = await stub(reply(401));
    expect(await uploader(url, failingCredentials('invalidate')).upload([event])).toEqual({
      kind: 'retryable',
      reason: 'credential refresh failed: TypeError',
    });
    expect(seen).toHaveLength(1);
  });

  it('reports a network error on the retry after a 401 as retryable', async () => {
    const { url, seen } = await stub(reply(401), drop);
    expect(await uploader(url).upload([event])).toMatchObject({ kind: 'retryable' });
    expect(seen).toHaveLength(2);
  });

  it('refreshes the credential once after a 401 and retries with the new token', async () => {
    const tokens = ['old', 'new'];
    const credentials: CredentialProvider = {
      current: () => Promise.resolve({ token: tokens[0] ?? '', expiresAt: new Date(8.64e15) }),
      invalidate: () => {
        tokens.shift();
        return Promise.resolve();
      },
    };
    const { url, seen } = await stub(reply(401), reply(200));

    expect(await uploader(url, credentials).upload([event])).toEqual({ kind: 'accepted' });
    expect(seen.map((s) => s.authorization)).toEqual(['Bearer old', 'Bearer new']);
  });

  it('stops as unauthorized when the refreshed credential is refused too', async () => {
    const { url, seen } = await stub(reply(401), reply(401));
    expect(await uploader(url).upload([event])).toEqual({ kind: 'unauthorized' });
    expect(seen).toHaveLength(2);
  });

  it('sends the same body for the same events, so a retry reuses their IDs', async () => {
    const { url, seen } = await stub(reply(503));
    await uploader(url).upload([event]);
    await uploader(url).upload([event]);
    expect(seen[1]?.body).toBe(seen[0]?.body);
  });
});

describe('retryAfterMs', () => {
  const now = new Date('2026-12-06T12:00:00Z');

  it.each([
    ['delay-seconds', '120', 120_000],
    ['an HTTP-date', 'Sun, 06 Dec 2026 12:02:00 GMT', 120_000],
    ['an HTTP-date already past', 'Sun, 06 Dec 2026 11:00:00 GMT', 0],
    ['garbage', 'soon', 0],
    ['no header', null, 0],
  ])('reads %s', (_name, header, expected) => {
    expect(retryAfterMs(header, now)).toBe(expected);
  });
});
