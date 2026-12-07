import { encodeBatch, OTLP_LOGS_PATH, type TelemetryEvent } from '@fwcoach/contracts';
import { z } from 'zod';

import type { CredentialProvider } from '../auth/credential-provider.js';

/**
 * What happened to one upload. Every outcome says what to do with the batch,
 * so the daemon never has to guess, and no batch can block the buffer
 * forever.
 */
export type UploadOutcome =
  /** 200 with no partialSuccess. Ack the batch. */
  | { kind: 'accepted' }
  /**
   * 200 with partialSuccess. OTLP reports only a count and free text, not
   * which records, so ack the whole batch and log the message. Resending
   * would be rejected the same way.
   */
  | { kind: 'partial'; rejectedCount: number; errorMessage: string }
  /** 400: the request as a whole is malformed. Ack it, log it, count it. A collector bug, not a retry case. */
  | { kind: 'rejected_request'; reason: string }
  /** 413: too big. Split the batch in half and upload each half. A single event that is still too big becomes event_rejected. */
  | { kind: 'too_large' }
  /** 429. Keep the batch and wait at least `retryAfterMs`. */
  | { kind: 'rate_limited'; retryAfterMs: number }
  /** Network error or 5xx. Keep the batch and back off. */
  | { kind: 'retryable'; reason: string }
  /** 401 after one credential refresh. Stop uploading and report in the heartbeat. */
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
  ) {}

  async upload(events: readonly TelemetryEvent[]): Promise<UploadOutcome> {
    const body = JSON.stringify(encodeBatch(events, { agentVersion: this.agentVersion }));
    let response = await this.post(body);
    if (response instanceof Response && response.status === 401) {
      await this.credentials.invalidate();
      response = await this.post(body);
    }
    if (!(response instanceof Response)) return { kind: 'retryable', reason: response.reason };
    return toOutcome(response);
  }

  private async post(body: string): Promise<Response | { reason: string }> {
    const { token } = await this.credentials.current();
    try {
      return await fetch(new URL(OTLP_LOGS_PATH, this.ingestUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      // fetch puts the cause (ECONNREFUSED, timeout) on `cause`, not the message.
      const cause = (error as { cause?: { code?: unknown } }).cause?.code;
      return { reason: typeof cause === 'string' ? cause : (error as Error).name };
    }
  }
}

async function toOutcome(response: Response): Promise<UploadOutcome> {
  switch (response.status) {
    case 200: {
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
    case 400: {
      const detail = ProblemDetail.safeParse(await response.json().catch(() => ({})));
      return { kind: 'rejected_request', reason: detail.data?.detail ?? 'HTTP 400' };
    }
    case 401:
      return { kind: 'unauthorized' };
    case 413:
      return { kind: 'too_large' };
    case 429:
      return {
        kind: 'rate_limited',
        retryAfterMs: retryAfterMs(response.headers.get('retry-after')),
      };
    default:
      // 5xx, and any status the pipeline should not send (404 from a wrong
      // URL, 403). Keeping the batch and backing off loses nothing.
      return { kind: 'retryable', reason: `HTTP ${String(response.status)}` };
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
