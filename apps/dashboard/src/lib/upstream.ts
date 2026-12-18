/**
 * How this app's server routes call the fwcoach query API. Server only: it
 * holds the API address and the dev identity.
 */
import 'server-only';

import { REQUEST_ID_HEADER } from '@fwcoach/contracts';

import type { ServerMode } from '@/config/enums';
import type { ServerConfig } from '@/config/server';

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
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      throw new UpstreamError(
        504,
        `The API at ${config.apiBaseUrl} did not answer within ${config.apiTimeoutMs} ms. Check its health with /readyz, or raise API_TIMEOUT_MS.`,
      );
    }
    throw new UpstreamError(
      502,
      `Could not reach the API at ${config.apiBaseUrl}. Start it with pnpm dev:api, or check API_BASE_URL.`,
    );
  }
}
