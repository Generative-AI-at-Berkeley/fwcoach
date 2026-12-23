import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  COLLECTOR_IDE,
  decodeBatch,
  EventType,
  eventId,
  Harness,
  OTLP_LOGS_PATH,
  OtlpLogsRequest,
  TelemetryEvent,
  UploadState,
} from '@fwcoach/contracts';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';

import { ClaudeCodeAdapter } from './adapters/claude-code/index.js';
import type { Cursor, HarnessAdapter } from './adapters/types.js';
import {
  devCredentials,
  StaticCredentialProvider,
  type CredentialProvider,
} from './auth/credential-provider.js';
import { JamfCredentialProvider } from './auth/jamf-credential-provider.js';
import { DiskBuffer } from './buffer/disk-buffer.js';
import { MemoryBuffer } from './buffer/memory-buffer.js';
import { CollectorConfig } from './config.js';
import { CURSOR_FILE, FileCursorStore } from './cursors.js';
import {
  collectOnce,
  emitHeartbeat,
  flushOnce,
  newDaemonState,
  runDaemon,
  type DaemonDeps,
} from './daemon.js';
import { HttpUploader, type Uploader, type UploadOutcome } from './upload/uploader.js';

const T0 = Date.parse('2026-12-06T12:00:00.000Z');

/** An adapter that returns `count` distinct observations in one pass, oldest first. */
const adapter = (count = 1, data: Record<string, unknown> = {}): HarnessAdapter => ({
  harness: Harness.ClaudeCode,
  detect: () => Promise.resolve({ installed: true, formats: ['test'], warnings: [] }),
  collect: () =>
    Promise.resolve({
      cursor: {},
      observations: Array.from({ length: count }, (_, i) => ({
        type: EventType.SessionStart,
        occurredAt: new Date(T0 + i * 1000).toISOString(),
        sourceKey: [`s${String(i)}`, 0],
        msg: 'session started',
        session: { sessionId: `s${String(i)}` },
        data,
      })),
    }),
});

const broken: HarnessAdapter = {
  harness: Harness.Kiro,
  detect: () => Promise.reject(new Error('boom')),
  collect: () => Promise.reject(new Error('unreachable')),
};

/** An uploader that answers with `outcomes` in order, then accepts everything. */
function scripted(outcomes: UploadOutcome[]): Uploader & { batches: TelemetryEvent[][] } {
  const batches: TelemetryEvent[][] = [];
  return {
    batches,
    upload: (batch) => {
      batches.push([...batch]);
      return Promise.resolve(outcomes.shift() ?? { kind: 'accepted' });
    },
  };
}

function deps(adapters: HarnessAdapter[]): DaemonDeps {
  const uploader: Uploader = { upload: () => Promise.reject(new Error('not used')) };
  return {
    config: {
      ingestUrl: 'http://localhost:4318',
      stateDir: '/tmp/unused',
      flushIntervalSeconds: 300,
      bufferMaxBytes: 1_000_000,
      contentLevel: 'L1',
      logLevel: 'silent',
      registerPath: '/v1/devices/register',
      rotatePath: '/v1/devices/credential',
      uploadIdes: [Harness.ClaudeCode, Harness.Cursor, COLLECTOR_IDE],
    },
    adapters,
    buffer: new MemoryBuffer(1_000_000),
    uploader,
    logger: pino({ level: 'silent' }),
    agentVersion: '0.1.0',
    device: {
      id: () => Promise.resolve('dev_TEST'),
      credentialExpiresAt: () => Promise.resolve(null),
    },
    cursors: new Map(),
  };
}

describe('collectOnce', () => {
  it('buffers events from a working adapter even when another one throws', async () => {
    const d = deps([broken, adapter()]);
    expect(await collectOnce(d, new AbortController().signal)).toEqual({ buffered: 1, dropped: 0 });
  });

  it('drops and counts an observation that carries content, without losing the pass', async () => {
    const d = deps([adapter(1, { prompt: 'secret' })]);
    expect(await collectOnce(d, new AbortController().signal)).toEqual({ buffered: 0, dropped: 1 });
  });
});

describe('collectOnce with a catalog', () => {
  // Synthetic names. The real catalog is Freshworks's and never in the repo.
  const named: HarnessAdapter = {
    ...adapter(),
    collect: () =>
      Promise.resolve({
        cursor: {},
        observations: [
          ...['acme-plugin:review', 'own-secret-skill'].map((name, i) => ({
            type: EventType.CommandInvoked,
            occurredAt: new Date(T0 + i * 1000).toISOString(),
            sourceKey: ['s1', 'cmd', i],
            msg: `invoked ${name}`,
            session: { sessionId: 's1' },
            data: {
              artifact: { name, resolved: true, type: 'skills' },
              invocation: { source: 'typed' },
            },
          })),
          ...['mcp__github__create_issue', 'mcp__private-crm__lookup'].map((name, i) => ({
            type: EventType.PostToolUse,
            occurredAt: new Date(T0 + 10_000 + i * 1000).toISOString(),
            sourceKey: ['s1', 'tool', i],
            msg: 'tool used',
            session: { sessionId: 's1' },
            data: { artifacts: [], tool: { name, duration_ms: 12 } },
          })),
        ],
      }),
  };

  async function sent(catalog: DaemonDeps['catalog']): Promise<string[]> {
    const d = { ...deps([named]), ...(catalog && { catalog }) };
    expect(await collectOnce(d, new AbortController().signal)).toEqual({ buffered: 4, dropped: 0 });
    const events = await d.buffer.peek({
      maxEvents: 10,
      maxBytes: 1_000_000,
      ides: d.config.uploadIdes,
    });
    return events.map((e) => {
      const data = e.data as { artifact?: { name: string }; tool?: { name: string } };
      return data.artifact?.name ?? data.tool?.name ?? '';
    });
  }

  it('sends catalog skill and MCP server names at L1 and masks the rest', async () => {
    const names = await sent({
      names: new Set(['acme-plugin:review']),
      mcpServers: new Set(['github']),
    });
    expect(names).toEqual([
      'acme-plugin:review',
      'custom',
      'mcp__github__create_issue',
      'mcp:custom',
    ]);
  });

  it('masks every name when no catalog is loaded', async () => {
    expect(await sent(undefined)).toEqual(['custom', 'custom', 'mcp:custom', 'mcp:custom']);
  });
});

describe('collectOnce validation warnings', () => {
  it('logs which fields failed, never their values', async () => {
    const lines: string[] = [];
    const bad: HarnessAdapter = {
      ...adapter(),
      collect: () =>
        Promise.resolve({
          cursor: {},
          observations: [
            {
              type: EventType.ToolFailed,
              occurredAt: '2026-10-07T11:40:19.000Z',
              sourceKey: ['s1', 1],
              msg: 'tool failed',
              session: { sessionId: 's1' },
              data: { tool: { name: 42, duration_ms: 'SECRET-VALUE' } },
            },
          ],
        }),
    };
    const d = {
      ...deps([bad]),
      logger: pino({ level: 'warn' }, { write: (line: string) => void lines.push(line) }),
    };
    expect(await collectOnce(d, new AbortController().signal)).toEqual({ buffered: 0, dropped: 1 });
    const warning = lines.map((l) => JSON.parse(l) as { msg: string; paths?: string[] });
    expect(warning).toHaveLength(1);
    expect(warning[0]?.msg).toBe('observation failed validation');
    expect(warning[0]?.paths).toEqual([
      '$.data.tool.name (invalid_type)',
      '$.data.tool.duration_ms (invalid_type)',
    ]);
    expect(lines.join('')).not.toContain('SECRET-VALUE');
  });
});

describe('runDaemon', () => {
  it('exits promptly when stopped during a pass, without starting a heartbeat', async () => {
    const controller = new AbortController();
    const stopping: HarnessAdapter = {
      ...adapter(),
      detect: () => {
        controller.abort();
        return Promise.resolve({ installed: false, formats: [], warnings: [] });
      },
    };
    const d = deps([stopping]);
    const started = Date.now();

    await runDaemon(d, controller.signal);

    expect(Date.now() - started).toBeLessThan(1000);
    // A heartbeat may wait on registration, which a stop cannot interrupt.
    expect((await d.buffer.stats()).events).toBe(0);
  });
});

const require = createRequire(import.meta.url);
const fixture = TelemetryEvent.parse(
  JSON.parse(
    readFileSync(require.resolve('@fwcoach/contracts/fixtures/v2/sessionStart.json'), 'utf8'),
  ),
);
const event = (n: number, msg = 'session started'): TelemetryEvent => ({
  ...fixture,
  event_id: eventId('daemon-test', n),
  msg,
});

const silent = pino({ level: 'silent' });
const REGISTER_PATH = '/v1/devices/register';
const ROTATE_PATH = '/v1/devices/credential';
const live = () => new AbortController().signal;

/** An unsigned device credential that expires in a day. The provider reads only `exp`. */
const jwt = (sub: string) =>
  `h.${Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 86_400 })).toString('base64url')}.s`;

/** A Jamf provider against `url`, with a synthetic registration credential in `stateDir`. */
function jamfProvider(url: string, stateDir: string): JamfCredentialProvider {
  writeFileSync(join(stateDir, 'registration'), 'synthetic-registration');
  return new JamfCredentialProvider({
    baseUrl: url,
    registerPath: REGISTER_PATH,
    rotatePath: ROTATE_PATH,
    registrationCredentialPath: join(stateDir, 'registration'),
    stateDir,
    logger: silent,
  });
}

type Handler = (events: TelemetryEvent[], res: ServerResponse, path: string) => void;

const reply =
  (
    status: number,
    body: unknown = {},
    headers: Record<string, string> = {},
  ): ((events: TelemetryEvent[], res: ServerResponse) => void) =>
  (_events, res) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

/** A stub ingest that decodes each upload and answers every request with `handler`. */
async function ingest(handler: Handler) {
  const requests: { path: string; events: TelemetryEvent[]; status: number }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => (body += chunk));
    req.on('end', () => {
      const path = req.url ?? '';
      const events =
        path === OTLP_LOGS_PATH
          ? decodeBatch(OtlpLogsRequest.parse(JSON.parse(body))).flatMap((r) =>
              r.ok ? [r.message.payload] : [],
            )
          : [];
      handler(events, res, path);
      requests.push({ path, events, status: res.statusCode });
    });
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  closers.push(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

/** Real DiskBuffer and HttpUploader against the stub, with a clock and jitter the test controls. */
function flushDeps(
  url: string,
  {
    random = (): number => 0.5,
    credentials = new StaticCredentialProvider('t1'),
  }: { random?: () => number; credentials?: CredentialProvider } = {},
) {
  const clock = { ms: T0 };
  const buffer = DiskBuffer.open(
    mkdtempSync(join(tmpdir(), 'fwcoach-daemon-')),
    10_000_000,
    silent,
  );
  closers.push(() => {
    buffer.close();
  });
  const d: DaemonDeps = {
    ...deps([]),
    buffer,
    uploader: new HttpUploader(url, credentials, '0.1.0'),
    now: () => new Date(clock.ms),
    random,
  };
  return { d, clock, state: newDaemonState() };
}

/** Log lines as parsed JSON, so a test can check what was logged. */
function captureLogs(d: DaemonDeps): Record<string, unknown>[] {
  const lines: Record<string, unknown>[] = [];
  d.logger = pino(
    { level: 'warn' },
    { write: (line: string) => lines.push(JSON.parse(line) as Record<string, unknown>) },
  );
  return lines;
}

const buffered = async (d: DaemonDeps) => (await d.buffer.stats()).events;

/** Flushes `passes` times, one flush interval apart, as runDaemon does. */
async function flushEveryInterval(
  { d, clock, state }: ReturnType<typeof flushDeps>,
  passes: number,
) {
  for (let pass = 0; pass < passes; pass++) {
    await flushOnce(d, live(), state);
    clock.ms += d.config.flushIntervalSeconds * 1000;
  }
}

describe('flushOnce', () => {
  it('drains the buffer in batches until it is empty', async () => {
    const server = await ingest(reply(200));
    const { d, state } = flushDeps(server.url);
    await d.buffer.append(Array.from({ length: 501 }, (_, i) => event(i)));

    await flushOnce(d, live(), state);

    expect(server.requests.map((r) => r.events.length)).toEqual([500, 1]);
    expect(await buffered(d)).toBe(0);
  });

  // Ingest records refused records itself (ingest_rejection), so the
  // heartbeat's `dropped` leaves them out and the collector only logs them.
  it('acks a partially accepted batch and logs the rejected count, not as dropped', async () => {
    const server = await ingest(
      reply(200, {
        partialSuccess: { rejectedLogRecords: 1, errorMessage: 'record 0: echoed-record-value' },
      }),
    );
    const { d, state } = flushDeps(server.url);
    const lines = captureLogs(d);
    await d.buffer.append([event(1), event(2)]);

    await flushOnce(d, live(), state);

    expect(await buffered(d)).toBe(0);
    expect(state.dropped).toBe(0);
    expect(server.requests).toHaveLength(1);
    expect(lines).toContainEqual(expect.objectContaining({ rejected: 1, of: 2 }));
    // The message is server text and may echo record values.
    expect(JSON.stringify(lines)).not.toContain('echoed-record-value');
  });

  // Ingest stores nothing for a 400 or 422 (docs/contracts/ingest.md), so the
  // heartbeat's `dropped` is the only count of these events anywhere.
  it.each([400, 422])(
    'acks a batch refused with %i instead of resending it, and counts it as dropped',
    async (status) => {
      const server = await ingest(reply(status, { detail: 'echoed-record-value is not valid' }));
      const { d, state } = flushDeps(server.url);
      const lines = captureLogs(d);
      await d.buffer.append([event(1), event(2)]);

      await flushOnce(d, live(), state);

      expect(await buffered(d)).toBe(0);
      expect(state.dropped).toBe(2);
      expect(server.requests).toHaveLength(1);
      expect(lines).toContainEqual(expect.objectContaining({ count: 2 }));
      expect(JSON.stringify(lines)).not.toContain('echoed-record-value');
    },
  );

  it('splits a batch that is too large and sends event_rejected for an event too large alone', async () => {
    const big = event(2, 'x'.repeat(5000));
    const server = await ingest((events, res) => {
      reply(events.some((e) => e.event_id === big.event_id) ? 413 : 200)(events, res);
    });
    const { d, state } = flushDeps(server.url);
    await d.buffer.append([event(1), big, event(3)]);

    await flushOnce(d, live(), state);

    const delivered = server.requests.filter((r) => r.status === 200).flatMap((r) => r.events);
    expect(delivered.map((e) => e.event_id)).toEqual([
      event(1).event_id,
      event(3).event_id,
      expect.any(String),
    ]);
    expect(delivered[2]?.data).toEqual({
      rejected: {
        event_id: big.event_id,
        event_type: EventType.SessionStart,
        bytes: Buffer.byteLength(JSON.stringify(big)),
        reason: 'too_large',
      },
    });
    expect(await buffered(d)).toBe(0);
  });

  it('retries a single event whose upload was cut off, instead of rejecting it at once', async () => {
    const big = event(1, 'x'.repeat(5000));
    const sent = scripted([{ kind: 'too_large', confirmed: false }]);
    const clock = { ms: T0 };
    const d: DaemonDeps = { ...deps([]), uploader: sent, now: () => new Date(clock.ms) };
    const state = newDaemonState();
    await d.buffer.append([big]);

    await flushOnce(d, live(), state);
    clock.ms += 3_600_000;
    await flushOnce(d, live(), state);

    expect(sent.batches.map((b) => b.map((e) => e.event_id))).toEqual([
      [big.event_id],
      [big.event_id],
    ]);
    expect(await buffered(d)).toBe(0);
  });

  it('rejects a single event whose upload is cut off three times in a row', async () => {
    const big = event(1, 'x'.repeat(5000));
    const cut = { kind: 'too_large', confirmed: false } as const;
    const sent = scripted([cut, cut, cut]);
    const clock = { ms: T0 };
    const d: DaemonDeps = { ...deps([]), uploader: sent, now: () => new Date(clock.ms) };
    const state = newDaemonState();
    await d.buffer.append([big]);

    for (let flush = 0; flush < 3; flush++) {
      await flushOnce(d, live(), state);
      clock.ms += 3_600_000;
    }

    expect(sent.batches.map((b) => b.map((e) => e.event_type))).toEqual([
      [EventType.SessionStart],
      [EventType.SessionStart],
      [EventType.SessionStart],
      [EventType.EventRejected],
    ]);
    expect(await buffered(d)).toBe(0);
  });

  it('gives up on the collector event and stops when ingest answers 413 to everything', async () => {
    const server = await ingest(reply(413));
    const { d, state } = flushDeps(server.url);
    await d.buffer.append([event(1)]);

    await flushOnce(d, live(), state);

    expect(server.requests.map((r) => r.events[0]?.event_type)).toEqual([
      EventType.SessionStart,
      EventType.EventRejected,
    ]);
    expect(await buffered(d)).toBe(0);
    expect(state.dropped).toBe(0);
  });

  it('keeps the batch while rate limited and waits at least Retry-After', async () => {
    let calls = 0;
    const server = await ingest((events, res) => {
      calls++;
      reply(calls === 1 ? 429 : 200, {}, { 'retry-after': '120' })(events, res);
    });
    const { d, clock, state } = flushDeps(server.url, { random: () => 0 });
    await d.buffer.append([event(1)]);

    await flushOnce(d, live(), state);
    expect(state.upload).toBe(UploadState.RateLimited);
    clock.ms = T0 + 119_999;
    await flushOnce(d, live(), state);
    expect(server.requests).toHaveLength(1);
    clock.ms = T0 + 120_000;
    await flushOnce(d, live(), state);

    expect(server.requests).toHaveLength(2);
    expect(await buffered(d)).toBe(0);
    expect(state.upload).toBe(UploadState.Ok);
  });

  it('waits at least a Retry-After given as an HTTP-date', async () => {
    // The uploader reads the date against the real clock. HTTP-dates have whole
    // seconds, so 122 s ahead is at least 121 s once truncated.
    const retryAt = new Date(Date.now() + 122_000).toUTCString();
    let calls = 0;
    const server = await ingest((events, res) => {
      calls++;
      reply(calls === 1 ? 429 : 200, {}, { 'retry-after': retryAt })(events, res);
    });
    const { d, clock, state } = flushDeps(server.url, { random: () => 0 });
    await d.buffer.append([event(1)]);

    await flushOnce(d, live(), state);
    clock.ms = T0 + 120_000;
    await flushOnce(d, live(), state);
    expect(server.requests).toHaveLength(1);
    clock.ms = T0 + 123_000;
    await flushOnce(d, live(), state);

    expect(server.requests).toHaveLength(2);
    expect(await buffered(d)).toBe(0);
  });

  // "No more 429s than the burst allows": the server lets `burst` requests
  // through back to back, so at most that many may be refused while the
  // collector learns its pace. Old behaviour hit a 429 on every flush. The
  // second bucket refills slower than its burst, so the pace learned from the
  // first burst is too fast and has to come down.
  it.each([
    { burst: 2, refillMs: 150_000 },
    { burst: 4, refillMs: 300_000 },
  ])(
    'drains the backlog of 72 hours offline at the server pace, with no more 429s than a burst of $burst',
    async ({ burst, refillMs }) => {
      const bucket = { tokens: burst, at: T0 };
      let clock = { ms: T0 };
      const server = await ingest((events, res) => {
        bucket.tokens = Math.min(burst, bucket.tokens + (clock.ms - bucket.at) / refillMs);
        bucket.at = clock.ms;
        if (bucket.tokens < 1) {
          const waitS = Math.ceil(((1 - bucket.tokens) * refillMs) / 1000);
          reply(429, {}, { 'retry-after': String(waitS) })(events, res);
          return;
        }
        bucket.tokens--;
        reply(200)(events, res);
      });
      const flush = flushDeps(server.url, { random: () => 0 });
      clock = flush.clock;
      const online = flush.d.uploader;
      flush.d.uploader = new HttpUploader(
        'http://127.0.0.1:1',
        new StaticCredentialProvider('t1'),
        '0.1.0',
      );
      // One event every 30 s for 72 hours, appended hourly while every flush
      // fails to connect: 8640 events, 18 batches, about 6 MB.
      const backlog = Array.from({ length: 8640 }, (_, i) => ({
        ...event(i),
        occurred_at: new Date(T0 + i * 30_000).toISOString(),
      }));
      for (let hour = 0; hour < 72; hour++) {
        await flush.d.buffer.append(backlog.slice(hour * 120, (hour + 1) * 120));
        await flushEveryInterval(flush, 12);
      }
      expect(await buffered(flush.d)).toBe(backlog.length);

      flush.d.uploader = online;
      await flushEveryInterval(flush, 30);

      const delivered = server.requests.filter((r) => r.status === 200).flatMap((r) => r.events);
      expect(await buffered(flush.d)).toBe(0);
      expect(delivered).toHaveLength(backlog.length);
      expect(new Set(delivered.map((e) => e.event_id))).toEqual(
        new Set(backlog.map((e) => e.event_id)),
      );
      expect(server.requests.filter((r) => r.status === 429).length).toBeLessThanOrEqual(burst);
    },
    60_000,
  );

  it('backs off with full jitter after a server error, doubling the window each time', async () => {
    const server = await ingest(reply(503));
    // Half of a window that starts at one flush interval (300 s) and doubles.
    const { d, clock, state } = flushDeps(server.url, { random: () => 0.5 });
    await d.buffer.append([event(1)]);

    await flushOnce(d, live(), state);
    clock.ms = T0 + 149_999;
    await flushOnce(d, live(), state);
    expect(server.requests).toHaveLength(1);
    clock.ms = T0 + 150_000;
    await flushOnce(d, live(), state);
    expect(server.requests).toHaveLength(2);
    clock.ms = T0 + 449_999;
    await flushOnce(d, live(), state);
    expect(server.requests).toHaveLength(2);
    clock.ms = T0 + 450_000;
    await flushOnce(d, live(), state);

    expect(server.requests).toHaveLength(3);
    expect(await buffered(d)).toBe(1);
    expect(state.upload).toBe(UploadState.BackingOff);
  });

  it('never backs off longer than 30 minutes', async () => {
    const server = await ingest(reply(503));
    const { d, clock } = flushDeps(server.url, { random: () => 1 });
    const state = { ...newDaemonState(), failures: 20 };
    await d.buffer.append([event(1)]);

    await flushOnce(d, live(), state);
    clock.ms = T0 + 30 * 60_000 - 1;
    await flushOnce(d, live(), state);
    expect(server.requests).toHaveLength(1);
    clock.ms = T0 + 30 * 60_000;
    await flushOnce(d, live(), state);

    expect(server.requests).toHaveLength(2);
  });

  it('waits at least the Retry-After on a 503', async () => {
    let calls = 0;
    const server = await ingest((events, res) => {
      calls++;
      reply(calls === 1 ? 503 : 200, {}, { 'retry-after': '900' })(events, res);
    });
    const { d, clock, state } = flushDeps(server.url, { random: () => 0 });
    await d.buffer.append([event(1)]);

    await flushOnce(d, live(), state);
    expect(state.upload).toBe(UploadState.BackingOff);
    clock.ms = T0 + 899_999;
    await flushOnce(d, live(), state);
    expect(server.requests).toHaveLength(1);
    clock.ms = T0 + 900_000;
    await flushOnce(d, live(), state);

    expect(server.requests).toHaveLength(2);
    expect(await buffered(d)).toBe(0);
    expect(state.upload).toBe(UploadState.Ok);
  });

  it('keeps the batch and backs off without registering again when a new credential is refused', async () => {
    // Registration succeeds, but uploads and rotation are refused.
    const server = await ingest((events, res, path) => {
      if (path === REGISTER_PATH)
        reply(200, { device_id: 'dev_JAMF', credential: jwt('new') })(events, res);
      else reply(401)(events, res);
    });
    const credentials = jamfProvider(server.url, mkdtempSync(join(tmpdir(), 'fwcoach-jamf-')));
    const { d, clock, state } = flushDeps(server.url, { credentials });
    await d.buffer.append([event(1)]);

    await flushOnce(d, live(), state);
    expect(state.upload).toBe(UploadState.BackingOff);
    clock.ms = state.retryAt;
    await flushOnce(d, live(), state);

    // The device registered moments ago, so a refusal waits out the register
    // cooldown instead of minting another device_id each attempt. First:
    // upload, refused; rotate, refused. Then only the rotation is retried.
    expect(server.requests.map((r) => r.path)).toEqual([
      REGISTER_PATH,
      OTLP_LOGS_PATH,
      ROTATE_PATH,
      ROTATE_PATH,
    ]);
    expect(state.upload).toBe(UploadState.BackingOff);
    expect(await buffered(d)).toBe(1);
  });

  it('reports unauthorized when the credential from a new registration is refused too', async () => {
    const now = Date.now();
    // Uploads and rotation are refused; registration succeeds.
    const server = await ingest((events, res, path) => {
      if (path === REGISTER_PATH)
        reply(200, { device_id: 'dev_JAMF2', credential: jwt('new') })(events, res);
      else reply(401)(events, res);
    });
    const stateDir = mkdtempSync(join(tmpdir(), 'fwcoach-jamf-'));
    // Registered two days ago, so the register cooldown has passed.
    writeFileSync(
      join(stateDir, 'device.json'),
      JSON.stringify({
        device_id: 'dev_JAMF',
        credential: jwt('old'),
        received_at: new Date(now).toISOString(),
        registered_at: new Date(now - 2 * 86_400_000).toISOString(),
      }),
    );
    const { d, state } = flushDeps(server.url, { credentials: jamfProvider(server.url, stateDir) });
    await d.buffer.append([event(1)]);

    await flushOnce(d, live(), state);

    // Upload, refused; rotate, refused; register; upload, refused.
    expect(server.requests.map((r) => r.path)).toEqual([
      OTLP_LOGS_PATH,
      ROTATE_PATH,
      REGISTER_PATH,
      OTLP_LOGS_PATH,
    ]);
    expect(state.upload).toBe(UploadState.Unauthorized);
    expect(await buffered(d)).toBe(1);
  });

  it('keeps events and backs off when there is no credential to send with', async () => {
    const server = await ingest(reply(200));
    const { d, state } = flushDeps(server.url, { credentials: devCredentials(undefined) });
    await d.buffer.append([event(1)]);

    await flushOnce(d, live(), state);

    expect(server.requests).toHaveLength(0);
    expect(await buffered(d)).toBe(1);
    expect(state.upload).toBe(UploadState.BackingOff);
  });
});

const kiro = (n: number): TelemetryEvent => ({
  ...event(n),
  source: { ...fixture.source, ide: Harness.Kiro },
});

describe('flushOnce with a source.ide the pipeline has not accepted', () => {
  it('by default uploads the heartbeat and accepted harnesses and holds kiro in the buffer', async () => {
    const server = await ingest(reply(200));
    const { d, state } = flushDeps(server.url);
    d.config = CollectorConfig.parse({ ingestUrl: server.url, stateDir: '/tmp/unused' });
    await d.buffer.append([kiro(1), event(2)]);
    await emitHeartbeat(d, live(), state);

    await flushOnce(d, live(), state);

    expect(server.requests.flatMap((r) => r.events.map((e) => e.event_type))).toEqual([
      EventType.SessionStart,
      EventType.DaemonHeartbeat,
    ]);
    expect(await buffered(d)).toBe(1);
  });

  it('uploads events queued behind more held events than one batch holds', async () => {
    const server = await ingest(reply(200));
    const { d, state } = flushDeps(server.url);
    await d.buffer.append(Array.from({ length: 501 }, (_, i) => kiro(i)));
    await d.buffer.append([event(1000)]);

    await flushOnce(d, live(), state);

    expect(server.requests.map((r) => r.events.map((e) => e.event_id))).toEqual([
      [event(1000).event_id],
    ]);
    expect(await buffered(d)).toBe(501);
  });

  it('releases held events on the next flush once the config lists their ide', async () => {
    const server = await ingest(reply(200));
    const { d, state } = flushDeps(server.url);
    await d.buffer.append([kiro(1)]);
    await flushOnce(d, live(), state);
    expect(server.requests).toHaveLength(0);

    d.config = { ...d.config, uploadIdes: [...d.config.uploadIdes, Harness.Kiro] };
    await flushOnce(d, live(), state);

    expect(server.requests.map((r) => r.events.map((e) => e.event_id))).toEqual([
      [kiro(1).event_id],
    ]);
    expect(await buffered(d)).toBe(0);
  });
});

/** An adapter that records the cursor it was given and returns the pass number as the next one. */
function cursorAdapter() {
  const since: (Cursor | undefined)[] = [];
  const base = adapter();
  const counting: HarnessAdapter = {
    ...base,
    collect: async (ctx) => {
      since.push(ctx.since);
      return { ...(await base.collect(ctx)), cursor: { offset: since.length } };
    },
  };
  return { adapter: counting, since };
}

describe('collectOnce cursors', () => {
  it('passes the saved cursor back on the next pass, also after a restart', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'fwcoach-cursors-'));
    const { adapter, since } = cursorAdapter();

    await collectOnce(
      { ...deps([adapter]), cursors: FileCursorStore.open(stateDir, silent) },
      live(),
    );
    await collectOnce(
      { ...deps([adapter]), cursors: FileCursorStore.open(stateDir, silent) },
      live(),
    );

    expect(since).toEqual([undefined, { offset: 1 }]);
    expect(statSync(join(stateDir, CURSOR_FILE)).mode & 0o777).toBe(0o600);
  });

  it('saves the event cursor under <harness>:events, apart from other readers of the harness', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'fwcoach-cursors-'));
    const { adapter } = cursorAdapter();

    await collectOnce(
      { ...deps([adapter]), cursors: FileCursorStore.open(stateDir, silent) },
      live(),
    );

    expect(JSON.parse(readFileSync(join(stateDir, CURSOR_FILE), 'utf8'))).toEqual({
      'claude-code:events': { offset: 1 },
    });
  });

  it('keeps a second adapter for the same harness under its own cursorKey', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'fwcoach-cursors-'));
    const sessions = cursorAdapter();
    const inventory = cursorAdapter();
    const keyed = { ...inventory.adapter, cursorKey: 'claude-code:inventory' };
    const run = () =>
      collectOnce(
        { ...deps([sessions.adapter, keyed]), cursors: FileCursorStore.open(stateDir, silent) },
        live(),
      );

    await run();
    await run();

    expect(JSON.parse(readFileSync(join(stateDir, CURSOR_FILE), 'utf8'))).toEqual({
      'claude-code:events': { offset: 2 },
      'claude-code:inventory': { offset: 2 },
    });
    expect(sessions.since).toEqual([undefined, { offset: 1 }]);
    expect(inventory.since).toEqual([undefined, { offset: 1 }]);
  });

  it('writes the cursor file at 0600 over a leftover temp file from a crash', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'fwcoach-cursors-'));
    writeFileSync(join(stateDir, `${CURSOR_FILE}.tmp`), '{}', { mode: 0o644 });
    const { adapter } = cursorAdapter();

    await collectOnce(
      { ...deps([adapter]), cursors: FileCursorStore.open(stateDir, silent) },
      live(),
    );

    expect(statSync(join(stateDir, CURSOR_FILE)).mode & 0o777).toBe(0o600);
    expect(readdirSync(stateDir)).toEqual([CURSOR_FILE]);
  });

  it('keeps the cursor where it was when the buffer append fails', async () => {
    const cursors = new Map<string, Cursor>();
    const { adapter, since } = cursorAdapter();
    const full = new MemoryBuffer(1_000_000);
    full.append = () => Promise.reject(new Error('disk full'));

    await collectOnce({ ...deps([adapter]), cursors, buffer: full }, live());
    await collectOnce({ ...deps([adapter]), cursors }, live());

    expect(since).toEqual([undefined, undefined]);
  });

  it('keeps the cursor where it was when a later part of a large pass fails to buffer', async () => {
    const cursors = new Map<string, Cursor>();
    const buffer = new MemoryBuffer(1_000_000);
    const firstAppend = buffer.append.bind(buffer);
    buffer.append = (events) => {
      buffer.append = () => Promise.reject(new Error('disk full'));
      return firstAppend(events);
    };

    await collectOnce({ ...deps([adapter(1200)]), cursors, buffer }, live());

    expect(cursors.get('claude-code:events')).toBeUndefined();
  });

  it('starts from the beginning when the cursor file is unreadable, and keeps it aside', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'fwcoach-cursors-'));
    writeFileSync(join(stateDir, CURSOR_FILE), '{"claude-code": ');
    const { adapter, since } = cursorAdapter();
    const warnings: string[] = [];
    const logger = pino({ level: 'warn' }, { write: (line: string) => warnings.push(line) });

    await collectOnce(
      { ...deps([adapter]), cursors: FileCursorStore.open(stateDir, logger) },
      live(),
    );
    // A second start opens the new file without tripping over the old one.
    await collectOnce(
      { ...deps([adapter]), cursors: FileCursorStore.open(stateDir, logger) },
      live(),
    );

    expect(since).toEqual([undefined, { offset: 1 }]);
    expect(
      readdirSync(stateDir).filter((f) => f.startsWith(`${CURSOR_FILE}.corrupt-`)),
    ).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('cursor file unreadable, moved aside');
  });
});

describe('collectOnce with a history larger than the buffer', () => {
  // A first run on a laptop with months of transcripts finds far more events
  // than the buffer holds. Reading them all in one pass evicted most of them
  // before the first upload, with the server reachable the whole time (#176).
  it('reads it over several passes and delivers every event once, evicting none', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fwcoach-history-'));
    const normal = join(import.meta.dirname, '..', 'fixtures', 'claude-code', 'normal', 'claude');
    const [project = ''] = readdirSync(join(normal, 'projects'));
    const [transcript = ''] = readdirSync(join(normal, 'projects', project));
    mkdirSync(join(root, 'projects', project), { recursive: true });
    for (let i = 0; i < 300; i++) {
      const session = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      cpSync(
        join(normal, 'projects', project, transcript),
        join(root, 'projects', project, `${session}.jsonl`),
      );
    }
    const all = await new ClaudeCodeAdapter({ root }).collect({ since: undefined, signal: live() });
    const uploader = scripted([]);
    // deps() gives a 1 MB buffer, about a third of this history.
    const d: DaemonDeps = { ...deps([new ClaudeCodeAdapter({ root })]), uploader };
    const state = newDaemonState();

    for (let pass = 0; pass < 200; pass++) {
      const { buffered } = await collectOnce(d, live(), state);
      expect((await d.buffer.stats()).evicted, `pass ${String(pass)}`).toBe(0);
      await flushOnce(d, live(), state);
      if (buffered === 0) break;
    }

    const delivered = uploader.batches.flat().map((e) => e.event_id);
    expect(all.observations.length).toBeGreaterThan(2500);
    expect(new Set(delivered).size).toBe(delivered.length);
    expect(delivered).toHaveLength(all.observations.length);
  }, 30_000);
});

describe('collectOnce without a device ID', () => {
  it('skips the pass and keeps every cursor when the device is not registered yet', async () => {
    const { adapter, since } = cursorAdapter();
    const d: DaemonDeps = {
      ...deps([adapter]),
      device: {
        id: () => Promise.reject(new Error('registration failed')),
        credentialExpiresAt: () => Promise.resolve(null),
      },
    };

    expect(await collectOnce(d, live())).toEqual({ buffered: 0, dropped: 0 });
    expect(since).toEqual([]);
    expect(d.cursors.get('claude-code:events')).toBeUndefined();
  });
});

describe('collectOnce warnings', () => {
  it('logs a warning that repeats at most 10 times an hour, and still counts every drop', async () => {
    const clock = { ms: T0 };
    const d: DaemonDeps = {
      ...deps([adapter(5000, { prompt: 'secret' })]),
      now: () => new Date(clock.ms),
    };
    const lines = captureLogs(d);
    const state = newDaemonState();

    const first = await collectOnce(d, live(), state);
    clock.ms = T0 + 3_600_000;
    await collectOnce(d, live(), state);

    expect(first.dropped).toBe(5000);
    expect(lines).toHaveLength(20);
    expect(lines[10]).toMatchObject({ suppressed: 4990 });
  });

  it('logs at most 10 errors an hour for each step that fails every pass', async () => {
    const controller = new AbortController();
    let calls = 0;
    const d: DaemonDeps = {
      ...deps([]),
      config: { ...deps([]).config, flushIntervalSeconds: 0.001 },
      device: {
        // Two calls a pass, from collection and the heartbeat. Stop after 30 passes.
        id: () => {
          if (++calls === 60) controller.abort();
          return Promise.reject(new Error('registration failed'));
        },
        credentialExpiresAt: () => Promise.reject(new Error('registration failed')),
      },
      now: () => new Date(T0),
    };
    const lines = captureLogs(d);

    await runDaemon(d, controller.signal);

    const count = (msg: string) => lines.filter((line) => line['msg'] === msg).length;
    expect(count('no device ID yet, collection skipped')).toBe(10);
    expect(count('heartbeat failed')).toBe(10);
  });
});

describe('runDaemon with a full buffer', () => {
  it('evicts the oldest events past bufferMaxBytes and reports the count in the heartbeat', async () => {
    const controller = new AbortController();
    // Stop after the first upload, so the run is one pass: collect, heartbeat, flush.
    const server = await ingest((events, res) => {
      controller.abort();
      reply(200)(events, res);
    });
    const { d } = flushDeps(server.url);
    const maxBytes = 20_000;
    const buffer = DiskBuffer.open(mkdtempSync(join(tmpdir(), 'fwcoach-evict-')), maxBytes, silent);
    closers.push(() => {
      buffer.close();
    });
    const collected = 100;

    await runDaemon(
      {
        ...d,
        adapters: [adapter(collected)],
        buffer,
        config: { ...d.config, bufferMaxBytes: maxBytes },
      },
      controller.signal,
    );

    const delivered = server.requests.flatMap((r) => r.events);
    const sessions = delivered.filter((e) => e.event_type === EventType.SessionStart);
    expect(sessions.length).toBeGreaterThan(0);
    expect(sessions.map((e) => e.session.session_id)).toEqual(
      Array.from({ length: collected }, (_, i) => `s${String(i)}`).slice(-sessions.length),
    );
    const heartbeat = delivered.find((e) => e.event_type === EventType.DaemonHeartbeat);
    // The heartbeat's own append can evict one more event, counted in the next heartbeat.
    const survivors = (heartbeat?.data as { buffer: { events: number; evicted: number } }).buffer;
    expect(survivors.evicted).toBeGreaterThan(0);
    expect(survivors.evicted).toBe(collected - survivors.events);
  });
});

describe('emitHeartbeat', () => {
  const heartbeatDeps = (clock: { ms: number }): DaemonDeps => ({
    ...deps([]),
    device: {
      id: () => Promise.resolve('dev_HEARTBEAT'),
      credentialExpiresAt: () => Promise.resolve(new Date('2026-12-31T00:00:00.000Z')),
    },
    now: () => new Date(clock.ms),
  });

  it('reports buffer levels, upload state, and drops since the previous heartbeat', async () => {
    const clock = { ms: T0 };
    const d = heartbeatDeps(clock);
    await d.buffer.append([event(1)]);
    const state = {
      ...newDaemonState(),
      upload: UploadState.BackingOff,
      lastSuccessAt: '2026-12-06T11:55:00.000Z',
      dropped: 2,
    };

    await emitHeartbeat(d, live(), state);
    clock.ms = T0 + 300_000;
    await emitHeartbeat(d, live(), state);

    const [, first, second] = await d.buffer.peek({ maxEvents: 10, maxBytes: 1_000_000 });
    expect(first).toMatchObject({
      event_type: EventType.DaemonHeartbeat,
      occurred_at: '2026-12-06T12:00:00.000Z',
      source: { ide: 'fwcoach' },
      device: { device_id: 'dev_HEARTBEAT' },
      ext: {},
      data: {
        buffer: {
          events: 1,
          bytes: Buffer.byteLength(JSON.stringify(event(1))),
          max_bytes: 1_000_000,
          evicted: 0,
        },
        dropped: 2,
        upload: { last_success_at: '2026-12-06T11:55:00.000Z', state: 'backing_off' },
        credential: { state: 'present', expires_at: '2026-12-31T00:00:00.000Z' },
      },
    });
    expect(second?.data).toMatchObject({ dropped: 0, buffer: { events: 2 } });
  });

  it('reports no credential while the device cannot get one', async () => {
    const d: DaemonDeps = {
      ...heartbeatDeps({ ms: T0 }),
      device: {
        id: () => Promise.resolve('dev_HEARTBEAT'),
        credentialExpiresAt: () => Promise.reject(new Error('registration refused')),
      },
    };

    await emitHeartbeat(d, live(), newDaemonState());

    const [heartbeat] = await d.buffer.peek({ maxEvents: 1, maxBytes: 1_000_000 });
    expect(heartbeat?.data).toMatchObject({ credential: { state: 'none', expires_at: null } });
  });

  it('gives a heartbeat after a restart in the same interval its own ID, so its counters are not dropped', async () => {
    const clock = { ms: T0 + 10_000 };
    const d = heartbeatDeps(clock);

    await emitHeartbeat(d, live(), newDaemonState());
    clock.ms = T0 + 290_000;
    await emitHeartbeat(d, live(), { ...newDaemonState(), dropped: 3 });

    const [first, second] = await d.buffer.peek({ maxEvents: 10, maxBytes: 1_000_000 });
    expect(second?.event_id).not.toBe(first?.event_id);
    expect(second?.data).toMatchObject({ dropped: 3 });
  });

  it('reports format drift per harness since the previous heartbeat, counts only', async () => {
    const clock = { ms: T0 };
    const totals = { unknownRecordTypes: 2, unknownFields: 5, unparsableLines: 1 };
    const drifting: HarnessAdapter = {
      ...adapter(0),
      drift: () => ({ ...totals, namesDropped: 0, names: { 'record:new-type': 2 } }),
    };
    const d = { ...heartbeatDeps(clock), adapters: [drifting, adapter(0)] };
    const state = newDaemonState();

    await emitHeartbeat(d, live(), state);
    totals.unknownFields += 3;
    clock.ms = T0 + 300_000;
    await emitHeartbeat(d, live(), state);

    const [first, second] = await d.buffer.peek({ maxEvents: 10, maxBytes: 1_000_000 });
    expect(first?.data).toMatchObject({
      drift: [
        {
          harness: Harness.ClaudeCode,
          unknown_record_types: 2,
          unknown_fields: 5,
          unparsable_lines: 1,
        },
      ],
    });
    expect(second?.data).toMatchObject({
      drift: [
        {
          harness: Harness.ClaudeCode,
          unknown_record_types: 0,
          unknown_fields: 3,
          unparsable_lines: 0,
        },
      ],
    });
    // A drift name is a format key. Only the counts leave the machine.
    expect(JSON.stringify(first)).not.toContain('new-type');
  });

  it('reports the last successful upload from before a restart', async () => {
    const clock = { ms: T0 };
    const d = heartbeatDeps(clock);

    await emitHeartbeat(d, live(), {
      ...newDaemonState(),
      lastSuccessAt: '2026-12-06T11:55:00.000Z',
    });
    clock.ms = T0 + 300_000;
    await emitHeartbeat(d, live(), newDaemonState());

    const [, second] = await d.buffer.peek({ maxEvents: 10, maxBytes: 1_000_000 });
    expect(second?.data).toMatchObject({ upload: { last_success_at: '2026-12-06T11:55:00.000Z' } });
  });
});
