import { encodeBatch, OTLP_LOGS_PATH, type TelemetryEvent } from '@fwcoach/contracts';
import { z } from 'zod';

import type { CredentialProvider } from '../auth/credential-provider.js';
import { endpoint } from './endpoint.js';

/**
 * What happened to one upload. Every outcome says what to do with the batch,
 * so the daemon never has to guess, and no batch can block the buffer
 * forever.
 *
 * Retryable: 408, 5xx, network errors, timeouts and credential failures.
 * Permanent: every other 4xx except 401, 413 and 429, which have their own
 * outcomes. Resending a permanent failure gets the same answer, so it is
 * acked as rejected_request rather than left to evict newer events.
 */
export type UploadOutcome =
  /** Any 2xx with no partialSuccess, including an empty or non-JSON body. Ack the batch. */
  | { kind: 'accepted' }
  /**
   * 2xx with partialSuccess. OTLP reports only a count and free text, not
   * which records, so ack the whole batch and log the message. Resending
   * would be rejected the same way.
   */
  | { kind: 'partial'; rejectedCount: number; errorMessage: string }
  /**
   * 400, or another permanent 4xx such as 403, 404 or 415. Ack it and log it
   * with the reason. The server records what it refuses, so the heartbeat's
   * `dropped` does not count it. A collector bug or a
   * misconfigured ingestUrl, not a retry case. `reason` is the server's
   * detail on a 400 and `HTTP <status>` otherwise.
   */
  | { kind: 'rejected_request'; reason: string }
  /** 413: too big. Split the batch in half and upload each half. A single event that is still too big becomes event_rejected. */
  | { kind: 'too_large' }
  /** 429. Keep the batch and wait at least `retryAfterMs`. */
  | { kind: 'rate_limited'; retryAfterMs: number }
  /** 408, 5xx, network error, timeout or credential failure. Keep the batch and back off. */
  | { kind: 'retryable'; reason: string }
  /** 401 after one credential refresh. Keep the batch, back off and retry; the heartbeat reports `unauthorized`. */
  | { kind: 'unauthorized' };

export interface Uploader {
  upload(events: readonly TelemetryEvent[]): Promise<UploadOutcome>;
}

/** A request that hangs this long is treated as a network failure. */
const REQUEST_TIMEOUT_MS = 60_000;

/**
 * Sends one OTLP batch (see `encodeBatch` in contracts) to `${ingestUrl}/v1/logs`
 * and says what happened. It never retries on its own except for one
 * credential refresh after a 401: backoff belongs to the daemon, which sees
 * every outcome. The same events always encode to the same body, so a retry
 * reuses their IDs.
 *
 * Nothing from the request or the response body reaches a log line or an
 * outcome, except the server's own error detail on a 400.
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
    let response = await this.post(body);
    if (response instanceof Response && response.status === 401) {
      await response.body?.cancel();
      try {
        await this.credentials.invalidate();
      } catch (error) {
        return { kind: 'retryable', reason: `credential refresh failed: ${failureCode(error)}` };
      }
      response = await this.post(body);
    }
    if (!(response instanceof Response)) return { kind: 'retryable', reason: response.reason };
    return toOutcome(response);
  }

  private async post(body: string): Promise<Response | { reason: string }> {
    let token: string;
    try {
      ({ token } = await this.credentials.current());
    } catch (error) {
      return { reason: `credential unavailable: ${failureCode(error)}` };
    }
    try {
      return await fetch(endpoint(this.ingestUrl, OTLP_LOGS_PATH), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      return { reason: failureCode(error) };
    }
  }
}

/**
 * A short code for a failure, safe to log: the `cause.code` (fetch puts
 * ECONNREFUSED there, not in the message) or the error's name. Never the
 * message, which a credential provider could fill with anything.
 */
function failureCode(error: unknown): string {
  const cause = (error as { cause?: { code?: unknown } }).cause?.code;
  if (typeof cause === 'string') return cause;
  return error instanceof Error ? error.name : 'unknown';
}

async function toOutcome(response: Response): Promise<UploadOutcome> {
  const { status } = response;
  if (status >= 200 && status < 300) {
    // An empty or non-JSON body still means the server took the batch.
    const parsed = OtlpExportResponse.safeParse(await response.json().catch(() => ({})));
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
  if (status === 400) {
    const detail = ProblemDetail.safeParse(await response.json().catch(() => ({})));
    return { kind: 'rejected_request', reason: detail.data?.detail ?? 'HTTP 400' };
  }
  // Release the keep-alive socket now rather than at garbage collection.
  await response.body?.cancel();
  switch (status) {
    case 401:
      return { kind: 'unauthorized' };
    case 413:
      return { kind: 'too_large' };
    case 429:
      return {
        kind: 'rate_limited',
        retryAfterMs: retryAfterMs(response.headers.get('retry-after')),
      };
    case 408:
      return { kind: 'retryable', reason: 'HTTP 408' };
    default:
      return status >= 400 && status < 500
        ? { kind: 'rejected_request', reason: `HTTP ${String(status)}` }
        : { kind: 'retryable', reason: `HTTP ${String(status)}` };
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
