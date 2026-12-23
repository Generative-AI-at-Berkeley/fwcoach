import { createHash, randomUUID } from 'node:crypto';

import {
  DEVICE_CREDENTIAL_PATH,
  DEVICE_REGISTER_PATH,
  decodeBatch,
  isRequestId,
  LOG_REDACT_CENSOR,
  LOG_REDACT_PATHS,
  OTLP_LOGS_PATH,
  OtlpLogsRequest,
  REQUEST_ID_HEADER,
} from '@fwcoach/contracts';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

import { CredentialPolicy, IngestLimits, ServerTimeouts } from './config.js';
import { bearer, sha256 } from './devices/credential.js';
import { MemoryDeviceRegistry } from './devices/memory-registry.js';
import type { AuthenticatedDevice, DeviceRegistry } from './devices/registry.js';
import { createMetrics, observeRequests, RecordOutcome, type IngestMetrics } from './metrics.js';
import { problem, useProblemHandlers } from './problem.js';
import { StoreUnavailableError, type EventStore, type Rejection } from './store/types.js';
import { TokenBuckets } from './rate-limit.js';
import {
  agentVersion,
  decodeRejection,
  hasUnstorableText,
  rawRecords,
  tooLargeRejection,
  unstorableRejection,
  windowRejection,
} from './rejections.js';
import { outsideWindow } from './window.js';

export interface AppOptions {
  store: EventStore;
  /** Fastify logger setting. Tests pass false. */
  logger?: boolean;
  /** Where log lines go. Defaults to stdout. Tests pass a capture stream. */
  logStream?: { write(line: string): void };
  /** Defaults to a fresh registry, which main.ts then serves on the metrics port. */
  metrics?: IngestMetrics;
  /** Largest request body accepted, in bytes. Bigger answers 413. The real pipeline's limit is unknown (docs/contracts/ingest.md). */
  bodyLimit?: number;
  /** Defaults from config.ts when omitted. */
  timeouts?: ServerTimeouts;
  /** The clock for the occurred_at window and the rate limiter. Tests pass a fixed one. */
  now?: () => Date;
  /** Defaults from config.ts when omitted. */
  limits?: IngestLimits;
  /** Defaults to an in-memory registry with config.ts's credential lifetimes. */
  devices?: DeviceRegistry;
  /** Tokens accepted on /v1/logs without the device flow (config.ts). Empty by default. */
  devTokens?: readonly string[];
}

// Long enough for a database restart, short enough that a laptop's
// 5-minute flush still lands in the same cycle.
const STORE_RETRY_AFTER_SECONDS = 5;

/**
 * The mock pipeline. Response shapes follow OTLP/HTTP: 200 with an optional
 * `partialSuccess` when some records were rejected, 400 for a request that is
 * not OTLP at all, 401 without a bearer token, 429 with Retry-After.
 */
export function buildApp({
  store,
  logger = true,
  logStream,
  metrics = createMetrics(),
  bodyLimit = 5 * 1024 * 1024,
  timeouts = ServerTimeouts.parse({}),
  now = () => new Date(),
  limits = IngestLimits.parse({}),
  devices = new MemoryDeviceRegistry(CredentialPolicy.parse({})),
  devTokens = [],
}: AppOptions): FastifyInstance {
  const devTokenSet = new Set(devTokens);
  const buckets = new TokenBuckets(
    { perMinute: limits.ratePerMinute, burst: limits.rateBurst },
    () => now().getTime(),
  );
  // Separate buckets, keyed by credential hash, so a collector stuck in a
  // register loop cannot spend its device's upload budget, and a flood of
  // registrations cannot fill the device table. Same limits: a healthy
  // collector registers once and rotates about daily.
  const deviceFlowBuckets = new TokenBuckets(
    { perMinute: limits.ratePerMinute, burst: limits.rateBurst },
    () => now().getTime(),
  );
  const app = Fastify({
    logger: logger && {
      redact: { paths: [...LOG_REDACT_PATHS], censor: LOG_REDACT_CENSOR },
      ...(logStream && { stream: logStream }),
    },
    bodyLimit,
    ...serverTimeouts(timeouts),
    genReqId: (request) => {
      const inbound = request.headers[REQUEST_ID_HEADER];
      return isRequestId(inbound) ? inbound : randomUUID();
    },
  });
  app.addHook('onRequest', (request, reply, done) => {
    void reply.header(REQUEST_ID_HEADER, request.id);
    done();
  });
  observeRequests(app, metrics);
  useProblemHandlers(app, 'No such route. The mock pipeline serves POST /v1/logs.');

  // Liveness: the process is up. Readiness: it can take a batch, so the
  // store must answer too. Fastify answers 503 by itself once close() starts,
  // so a draining instance drops out of rotation.
  // `store` lets the e2e suite turn its Postgres checks on when events are
  // really stored there. The tables existing is not enough: migrations merge
  // before the store that writes to them.
  app.get('/healthz', () => ({ status: 'ok' }));
  app.get('/readyz', async (_request, reply) => {
    if (!(await store.ready()))
      return reply.status(503).send({ status: 'unavailable', store: store.kind });
    return { status: 'ok', store: store.kind };
  });

  app.post(OTLP_LOGS_PATH, async (request, reply) => {
    const token = bearer(request.headers.authorization);
    if (token === null) return problem(reply, 401, 'Missing bearer token.');
    const device = await deviceCall(request, reply, () => authenticate(token));
    if (device === undefined) return reply;
    if (device === null) {
      return problem(
        reply,
        401,
        'Unknown, expired or revoked device credential. Rotate or register again.',
      );
    }
    const { deviceId, engineerId } = device;

    // Before anything is parsed or written, so a 429 never follows a partial
    // write and the collector can safely resend the whole batch later.
    const decision = buckets.take(deviceId);
    if (!decision.allowed) {
      void reply.header('retry-after', String(decision.retryAfterSeconds));
      return problem(reply, 429, 'Too many uploads from this device. Retry after the delay given.');
    }

    const parsed = OtlpLogsRequest.safeParse(request.body);
    if (!parsed.success) return problem(reply, 400, 'Body is not an OTLP JSON logs request.');

    // Out-of-window dates are rejected per record, before the store, because
    // each distinct month can create a partition (see window.ts). Every
    // rejected record becomes an ingest_rejection row with a reason code and
    // a hash of what was sent, never the content.
    const at = now();
    const raw = rawRecords(parsed.data);
    const rejections: Rejection[] = [];
    const decoded = decodeBatch(parsed.data).map((r) => {
      // Size first: an oversized record is too_large whatever else is wrong
      // with it, and is never passed on, decoded or not.
      if ((raw[r.index] ?? '').length > limits.maxRecordBytes) {
        rejections.push(tooLargeRejection(r.index, raw[r.index] ?? ''));
        return {
          ok: false as const,
          index: r.index,
          error: `record is larger than ${String(limits.maxRecordBytes)} bytes`,
        };
      }
      if (!r.ok) {
        rejections.push(decodeRejection(r, raw[r.index] ?? ''));
        return r;
      }
      if (hasUnstorableText(r.message)) {
        rejections.push(unstorableRejection(r.index, r.message.msg_id, raw[r.index] ?? ''));
        return {
          ok: false as const,
          index: r.index,
          error: 'record carries U+0000 or a lone surrogate, which cannot be stored',
        };
      }
      if (!outsideWindow(r.message.payload.occurred_at, at)) return r;
      rejections.push(windowRejection(r.index, r.message.msg_id, raw[r.index] ?? ''));
      return {
        ok: false as const,
        index: r.index,
        error: 'occurred_at is outside the accepted window (13 months back to 1 day ahead)',
      };
    });
    const accepted = decoded.flatMap((r) => (r.ok ? [r.message] : []));
    const rejected = decoded.filter((r) => !r.ok);

    let result;
    try {
      result = await store.store(deviceId, accepted, {
        rejections,
        agentVersion: agentVersion(parsed.data),
        requestId: request.id,
        engineerId,
      });
    } catch (err) {
      if (!(err instanceof StoreUnavailableError)) throw err;
      // 503, not 500: the batch is fine and nothing was committed, so the
      // collector should keep it and retry. OTLP clients do not retry a 500.
      request.log.warn({ err, deviceId }, 'store unavailable');
      void reply.header('retry-after', String(STORE_RETRY_AFTER_SECONDS));
      return problem(reply, 503, 'Event store unavailable. Keep the batch and retry.');
    }
    request.log.info(
      { deviceId, ...result, rejected: rejected.length, durationMs: Math.round(reply.elapsedTime) },
      'batch stored',
    );
    metrics.records.inc({ outcome: RecordOutcome.Accepted }, result.inserted);
    metrics.records.inc({ outcome: RecordOutcome.Duplicate }, result.duplicates);
    metrics.records.inc({ outcome: RecordOutcome.Rejected }, rejected.length);

    return rejected.length === 0
      ? {}
      : {
          partialSuccess: {
            rejectedLogRecords: rejected.length,
            errorMessage: rejected.map((r) => `record ${r.index}: ${r.error}`).join('\n'),
          },
        };
  });

  // The device flow the collector reuses (docs/contracts/ingest.md, agreed
  // on #59). The mock accepts any registration credential: the real pipeline
  // checks it against Jamf, which the mock cannot.
  app.post(DEVICE_REGISTER_PATH, async (request, reply) => {
    const token = bearer(request.headers.authorization);
    if (token === null) return problem(reply, 401, 'Missing registration credential.');
    const hash = sha256(token);
    if (!takeDeviceFlow(hash, reply)) return reply;
    const registered = await deviceCall(request, reply, () => devices.register(hash, now()));
    if (registered === undefined) return reply;
    // The device ID is logged; neither credential ever is.
    request.log.info({ deviceId: registered.deviceId }, 'device registered');
    return { device_id: registered.deviceId, credential: registered.credential.token };
  });

  app.post(DEVICE_CREDENTIAL_PATH, async (request, reply) => {
    const token = bearer(request.headers.authorization);
    if (token === null) return problem(reply, 401, 'Missing device credential.');
    const hash = sha256(token);
    if (!takeDeviceFlow(hash, reply)) return reply;
    const next = await deviceCall(request, reply, () => devices.rotate(hash, now()));
    if (next === undefined) return reply;
    if (next === null) {
      return problem(reply, 401, 'Unknown, expired or revoked device credential. Register again.');
    }
    return { credential: next.token };
  });

  // A dev token (local development only) maps to a device ID derived from its
  // hash, never the token itself: the device ID is logged and stored.
  function authenticate(token: string): Promise<AuthenticatedDevice | null> {
    if (devTokenSet.has(token)) {
      return Promise.resolve({ deviceId: devTokenDevice(token), engineerId: null });
    }
    return devices.authenticate(sha256(token), now());
  }

  function takeDeviceFlow(hash: Buffer, reply: FastifyReply): boolean {
    const decision = deviceFlowBuckets.take(hash.toString('hex'));
    if (decision.allowed) return true;
    void reply.header('retry-after', String(decision.retryAfterSeconds));
    void problem(reply, 429, 'Too many device flow calls. Retry after the delay given.');
    return false;
  }

  // Undefined when the registry was unavailable and a 503 has been sent.
  async function deviceCall<T>(
    request: FastifyRequest,
    reply: FastifyReply,
    call: () => Promise<T>,
  ): Promise<T | undefined> {
    try {
      return await call();
    } catch (err) {
      if (!(err instanceof StoreUnavailableError)) throw err;
      request.log.warn({ err }, 'device registry unavailable');
      void reply.header('retry-after', String(STORE_RETRY_AFTER_SECONDS));
      void problem(reply, 503, 'Device registry unavailable. Retry after the delay given.');
      return undefined;
    }
  }

  return app;
}

function devTokenDevice(token: string): string {
  return `dev_${createHash('sha256').update(token).digest('hex').slice(0, 16)}`;
}

function serverTimeouts(timeouts: ServerTimeouts) {
  return {
    requestTimeout: timeouts.requestTimeoutMs,
    connectionTimeout: timeouts.connectionTimeoutMs,
    keepAliveTimeout: timeouts.keepAliveTimeoutMs,
  };
}
