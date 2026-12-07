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
      const entry = { authorization: req.headers.authorization, body };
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

const reply =
  (status: number, body: unknown = {}, headers: Record<string, string> = {}): Handler =>
  (_seen, res) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };

const uploader = (
  url: string,
  credentials: CredentialProvider = new StaticCredentialProvider('t1'),
) => new HttpUploader(url, credentials, '0.1.0');

describe('HttpUploader', () => {
  it.each([
    ['accepted', reply(200), { kind: 'accepted' }],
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
    ['too_large', reply(413), { kind: 'too_large' }],
    [
      'rate_limited',
      reply(429, {}, { 'retry-after': '120' }),
      { kind: 'rate_limited', retryAfterMs: 120_000 },
    ],
    ['retryable on 5xx', reply(503), { kind: 'retryable', reason: 'HTTP 503' }],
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
