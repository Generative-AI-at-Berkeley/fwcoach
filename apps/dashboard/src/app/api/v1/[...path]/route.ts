import { REQUEST_ID_HEADER } from '@fwcoach/contracts';
import { NextResponse } from 'next/server';

import { ServerMode } from '@/config/enums';
import { ConfigError, loadServerConfig } from '@/config/server';
import { problemResponse as problem } from '@/lib/problem-response';
import { fetchApi, UpstreamError } from '@/lib/upstream';
import { mockResponseFor } from '@/mock/routes';

/**
 * The browser's only way to the query API. Read only, because the API is.
 * Identity is added server side by fetchApi. No browser header is forwarded,
 * X-Request-ID included: the proxy mints its own per call.
 */

/**
 * Next decodes the segments, so `%2F` or `..` arrive as plain text. Refuse
 * them rather than build a URL that points somewhere else on the API.
 */
function safeSegments(path: readonly string[]): string[] | null {
  const ok = path.every(
    (segment) => segment !== '' && segment !== '.' && segment !== '..' && !segment.includes('/'),
  );
  return ok ? [...path] : null;
}

type Context = { params: Promise<{ path: string[] }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  const requestId = crypto.randomUUID();
  const segments = safeSegments((await context.params).path);
  if (!segments) return problem(400, 'Invalid API path.', requestId);

  let config;
  try {
    config = loadServerConfig();
  } catch (error) {
    if (error instanceof ConfigError) return problem(503, error.message, requestId);
    throw error;
  }

  const url = new URL(request.url);
  if (config.mode === ServerMode.Mock) {
    const result = mockResponseFor(segments, url.searchParams);
    return result.status === 200
      ? NextResponse.json(result.body)
      : problem(result.status, result.detail, requestId);
  }

  const pathAndSearch = `${segments.map(encodeURIComponent).join('/')}${url.search}`;
  let upstream;
  try {
    upstream = await fetchApi(config, pathAndSearch, requestId);
  } catch (error) {
    if (error instanceof UpstreamError) return problem(error.status, error.message, requestId);
    throw error;
  }
  return new NextResponse(upstream.body, {
    status: upstream.status,
    headers: {
      'content-type': upstream.headers.get('content-type') ?? 'application/json',
      [REQUEST_ID_HEADER]: requestId,
    },
  });
}
