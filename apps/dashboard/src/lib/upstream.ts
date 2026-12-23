/**
 * How this app's server routes call the fwcoach query API. Server only: it
 * holds the API address and the dev identity.
 */
import 'server-only';

import { REQUEST_ID_HEADER } from '@fwcoach/contracts';

import type { ServerMode } from '@/config/enums';
import type { ServerConfig } from '@/config/server';
import { logger } from '@/lib/logger';

export type ApiServerConfig = Extract<ServerConfig, { mode: typeof ServerMode.Api }>;

/** The API did not answer. Carries the status and sentence for a problem response. */
export class UpstreamError extends Error {
  constructor(
    readonly status: 502 | 504,
    detail: string,
  ) {
    super(detail);
    this.name = 'UpstreamError';
  }
}

/**
 * GET `/v1/<pathAndSearch>` with the configured identity. Headers from the
 * browser are never passed in: a client that could send X-Dev-Engineer could
 * claim to be anyone. The caller mints the request ID, so the ID in an API
 * log line always came from this server.
 */
export async function fetchApi(
  config: ApiServerConfig,
  pathAndSearch: string,
  requestId: string,
): Promise<Response> {
  const headers = new Headers({
    accept: 'application/json',
    'x-dev-engineer': config.devEngineer,
    [REQUEST_ID_HEADER]: requestId,
  });
  if (config.devRoles) headers.set('x-dev-roles', config.devRoles);

  try {
    return await fetch(`${config.apiBaseUrl}/v1/${pathAndSearch}`, {
      headers,
      cache: 'no-store',
      signal: AbortSignal.timeout(config.apiTimeoutMs),
    });
  } catch (error) {
    // The API's address is internal, so it goes to this server's log and
    // never into the problem the browser sees. The request ID links the two.
    const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
    logger.error(
      {
        requestId,
        apiBaseUrl: config.apiBaseUrl,
        timeoutMs: config.apiTimeoutMs,
        error: error instanceof Error ? error.name : 'unknown',
      },
      timedOut ? 'API did not answer in time' : 'API unreachable',
    );
    if (timedOut) {
      throw new UpstreamError(
        504,
        `The API did not answer within ${config.apiTimeoutMs} ms. Try again in a minute. If it keeps happening, an operator can raise API_TIMEOUT_MS or check the dashboard log for this request ID.`,
      );
    }
    throw new UpstreamError(
      502,
      'Could not reach the API. Try again in a minute. If it keeps happening, an operator can check API_BASE_URL and the dashboard log for this request ID.',
    );
  }
}
