import { createHash, randomUUID } from 'node:crypto';

import {
  decodeBatch,
  isRequestId,
  LOG_REDACT_CENSOR,
  LOG_REDACT_PATHS,
  OTLP_LOGS_PATH,
  OtlpLogsRequest,
  REQUEST_ID_HEADER,
} from '@fwcoach/contracts';
import Fastify, { type FastifyInstance } from 'fastify';

import { IngestLimits, ServerTimeouts } from './config.js';
import { createMetrics, observeRequests, RecordOutcome, type IngestMetrics } from './metrics.js';
import { problem, useProblemHandlers } from './problem.js';
import { StoreUnavailableError, type EventStore, type Rejection } from './store/types.js';
import { TokenBuckets } from './rate-limit.js';
import {
  agentVersion,
  decodeRejection,
  rawRecords,
  tooLargeRejection,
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
}: AppOptions): FastifyInstance {
  const buckets = new TokenBuckets(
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
    const deviceId = authenticate(request.headers.authorization);
    if (deviceId === null) return problem(reply, 401, 'Missing or invalid bearer token.');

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
      });
    } catch (err) {
      if (!(err instanceof StoreUnavailableError)) throw err;
      // 503, not 500: the batch is fine and nothing was committed, so the
      // collector should keep it and retry. OTLP clients do not retry a 500.
      request.log.warn({ err, deviceId }, 'store unavailable');
      void reply.header('retry-after', String(STORE_RETRY_AFTER_SECONDS));
      return problem(reply, 503, 'Event store unavailable. Keep the batch and retry.');
    }
    request.log.info({ deviceId, ...result, rejected: rejected.length }, 'batch stored');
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

  // TODO(BE-1): mock the device flow the collector reuses (see
  // docs/contracts/ingest.md). Registration exchanges the Jamf-provisioned
  // credential for a device ID and a rotating credential; rotation issues the
  // next one before the current expires.
  app.post('/v1/devices/register', (_request, reply) =>
    problem(reply, 501, 'Not implemented (BE-1).'),
  );
  app.post('/v1/devices/credential', (_request, reply) =>
    problem(reply, 501, 'Not implemented (BE-1).'),
  );

  return app;
}

/**
 * TODO(BE-1): verify the rotating device credential and map it to the
 * engineer and device it was issued to. Until then any bearer token is
 * accepted, and the device ID is a hash of it. Never the token itself: the
 * device ID is logged and stored.
 */
function authenticate(header: string | undefined): string | null {
  const token = /^Bearer (\S+)$/.exec(header ?? '')?.[1];
  if (token === undefined) return null;
  return `dev_${createHash('sha256').update(token).digest('hex').slice(0, 16)}`;
}

function serverTimeouts(timeouts: ServerTimeouts) {
  return {
    requestTimeout: timeouts.requestTimeoutMs,
    connectionTimeout: timeouts.connectionTimeoutMs,
    keepAliveTimeout: timeouts.keepAliveTimeoutMs,
  };
}
