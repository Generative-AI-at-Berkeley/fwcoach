import { encodeBatch, OTLP_LOGS_PATH, type TelemetryEvent } from '@fwcoach/contracts';
import { z } from 'zod';

import type { CredentialProvider } from '../auth/credential-provider.js';
import { endpoint } from './endpoint.js';
import { post, type PostResponse } from './post.js';

/**
 * What happened to one upload. Every outcome says what to do with the batch,
 * so the daemon never has to guess.
 *
 * Only a 400 or 422 is permanent: the server read the body and refused its
 * content, so resending gets the same answer and the batch is acked as
 * rejected_request. Retrying it would also block every batch behind it. Every
 * other 4xx except 401, 413 and 429 (which have their own outcomes) is
 * retryable. A 403 from a gateway or a 404 from a wrong ingestUrl says nothing
 * about the batch, and acking it would delete the whole backlog. The batch
 * stays buffered until the config is fixed. Past the buffer's maxBytes the
 * oldest events are evicted and counted, as for any outage.
 */
export type UploadOutcome =
  /** Any 2xx with no partialSuccess, including an empty or non-JSON body. Ack the batch. */
  | { kind: 'accepted' }
  /**
   * 2xx with partialSuccess. OTLP reports only a count and free text, not
   * which records, so ack the whole batch. Resending would be rejected the
   * same way. The daemon logs the count, never `errorMessage`, which may echo
   * record values.
   */
  | { kind: 'partial'; rejectedCount: number; errorMessage: string }
  /**
   * 400 or 422. Ack it. Ingest stores nothing for the batch, so the daemon
   * counts its events in the heartbeat's `dropped`. A collector bug, not a retry case. `reason`
   * is the server's detail, or `HTTP <status>`. The daemon logs the count and kind
   * only, because the detail may echo record values.
   */
  | { kind: 'rejected_request'; reason: string }
  /**
   * 413 (`confirmed`), or the connection reset while sending a body over
   * RESET_MEANS_TOO_LARGE_BYTES. Split the batch in half and upload each
   * half. A single event that is still too big becomes event_rejected, after
   * a few tries when the size was only inferred from a reset.
   */
  | { kind: 'too_large'; confirmed: boolean }
  /** 429. Keep the batch and wait at least `retryAfterMs`. */
  | { kind: 'rate_limited'; retryAfterMs: number }
  /**
   * Any other 4xx (403, 404, 408, 415 and so on), 5xx, network error, timeout
   * or credential failure. Keep the batch and back off. `retryAfterMs` is the
   * response's Retry-After, such as on the 503 ingest sends while its event
   * store is down: wait at least that long even when the backoff is shorter.
   * It is absent when there was no response or no readable header.
   */
  | { kind: 'retryable'; reason: string; retryAfterMs?: number }
  /** 401 after one credential refresh. Keep the batch, back off and retry; the heartbeat reports `unauthorized`. */
  | { kind: 'unauthorized' };

export interface Uploader {
  upload(events: readonly TelemetryEvent[]): Promise<UploadOutcome>;
}

/** A request that hangs this long is treated as a network failure. */
const REQUEST_TIMEOUT_MS = 60_000;

/**
 * A server or proxy that refuses a large body often closes the socket while
 * the client is still writing it, so the client sees ECONNRESET or EPIPE
 * instead of the 413. Above this size a reset is read as too_large, so the
 * daemon splits the batch rather than resending the same body for as long as
 * its backoff lasts. A small body is rarely refused for size, so a reset on
 * one is a plain network failure. Reading it as too_large would split
 * batches, or reject single events, that the server would have taken.
 */
const RESET_MEANS_TOO_LARGE_BYTES = 64 * 1024;

/**
 * A connection the server cut while the request was being sent: a socket read
 * or write that failed with ECONNRESET or EPIPE. node:http also says
 * ECONNRESET, with no syscall, for "socket hang up": a close without a
 * response after the server read the whole request. That says nothing about
 * the body's size (fetch called it UND_ERR_SOCKET), so it stays retryable.
 */
function cutWhileSending(error: unknown): boolean {
  const { code, syscall } = error as { code?: unknown; syscall?: unknown };
  return (code === 'ECONNRESET' || code === 'EPIPE') && (syscall === 'read' || syscall === 'write');
}

/**
 * Sends one OTLP batch (see `encodeBatch` in contracts) to `${ingestUrl}/v1/logs`
 * and says what happened. It never retries on its own except for one
 * credential refresh after a 401: backoff belongs to the daemon, which sees
 * every outcome. The same events always encode to the same body, so a retry
 * reuses their IDs.
 *
 * Nothing from the request or the response body reaches a log line. Only the
 * server's own error detail on a 400 and the partialSuccess message reach an
 * outcome, and the daemon does not log either.
 */
export class HttpUploader implements Uploader {
  constructor(
    private readonly ingestUrl: string,
    private readonly credentials: CredentialProvider,
    private readonly agentVersion: string,
    private readonly timeoutMs: number = REQUEST_TIMEOUT_MS,
  ) {}

  async upload(events: readonly TelemetryEvent[]): Promise<UploadOutcome> {
    const body = JSON.stringify(encodeBatch(events, { agentVersion: this.agentVersion }));
    let response = await this.send(body);
    if ('status' in response && response.status === 401) {
      try {
        await this.credentials.invalidate();
      } catch (error) {
        return { kind: 'retryable', reason: `credential refresh failed: ${failureCode(error)}` };
      }
      response = await this.send(body);
    }
    if (!('status' in response)) return response;
    return toOutcome(response);
  }

  private async send(body: string): Promise<PostResponse | UploadOutcome> {
    let token: string;
    try {
      ({ token } = await this.credentials.current());
    } catch (error) {
      return { kind: 'retryable', reason: `credential unavailable: ${failureCode(error)}` };
    }
    try {
      return await post(
        endpoint(this.ingestUrl, OTLP_LOGS_PATH),
        { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body,
        this.timeoutMs,
      );
    } catch (error) {
      if (cutWhileSending(error) && Buffer.byteLength(body) > RESET_MEANS_TOO_LARGE_BYTES) {
        return { kind: 'too_large', confirmed: false };
      }
      return { kind: 'retryable', reason: failureCode(error) };
    }
  }
}

/**
 * A short code for a failure, safe to log: the system error code, such as
 * ECONNREFUSED, or the error's name. Never the message, which a credential
 * provider could fill with anything.
 */
function failureCode(error: unknown): string {
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string') return code;
  return error instanceof Error ? error.name : 'unknown';
}

/** The body as JSON, or `{}` when it is empty or not JSON. */
function jsonBody(response: PostResponse): unknown {
  try {
    return JSON.parse(response.body);
  } catch {
    return {};
  }
}

function toOutcome(response: PostResponse): UploadOutcome {
  const { status } = response;
  if (status >= 200 && status < 300) {
    // An empty or non-JSON body still means the server took the batch.
    const parsed = OtlpExportResponse.safeParse(jsonBody(response));
    const partial = parsed.success ? parsed.data.partialSuccess : undefined;
    if (partial !== undefined && partial.rejectedLogRecords > 0) {
      return {
        kind: 'partial',
        rejectedCount: partial.rejectedLogRecords,
        errorMessage: partial.errorMessage ?? '',
      };
    }
    return { kind: 'accepted' };
  }
  if (status === 400 || status === 422) {
    const detail = ProblemDetail.safeParse(jsonBody(response));
    return { kind: 'rejected_request', reason: detail.data?.detail ?? `HTTP ${String(status)}` };
  }
  switch (status) {
    case 401:
      return { kind: 'unauthorized' };
    case 413:
      return { kind: 'too_large', confirmed: true };
    case 429:
      return {
        kind: 'rate_limited',
        retryAfterMs: retryAfterMs(response.headers['retry-after'] ?? null),
      };
    default: {
      const wait = retryAfterMs(response.headers['retry-after'] ?? null);
      return {
        kind: 'retryable',
        reason: `HTTP ${String(status)}`,
        ...(wait > 0 ? { retryAfterMs: wait } : {}),
      };
    }
  }
}

const OtlpExportResponse = z.object({
  partialSuccess: z
    .object({
      rejectedLogRecords: z.coerce.number().int().nonnegative(),
      errorMessage: z.string().optional(),
    })
    .optional(),
});

const ProblemDetail = z.object({ detail: z.string() });

/**
 * Retry-After is either delay-seconds or an HTTP-date (RFC 9110 10.2.3).
 * Missing or unreadable means 0, and the daemon's own backoff still applies.
 */
export function retryAfterMs(header: string | null, now: Date = new Date()): number {
  if (header === null) return 0;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? 0 : Math.max(0, date - now.getTime());
}
