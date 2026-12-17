import type { IncomingHttpHeaders } from 'node:http';

export interface PostResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** The error a request fails with when it outlives its timeout. */
class TimeoutError extends Error {
  override readonly name = 'TimeoutError';
}

/**
 * POSTs `body` to `url` and resolves with the whole response, whatever its
 * status. Rejects on a network error, or with a TimeoutError when the response
 * has not ended within `timeoutMs`.
 *
 * Plain node:http rather than fetch, for the collector's memory budget
 * (issue #10): fetch loads undici and compiles its WebAssembly HTTP parser,
 * which costs 13 MB on the first request and over 40 MB once V8 optimizes it.
 * No keep-alive agent and a timeout that is disarmed on completion, so nothing
 * from a request wakes the daemon between passes.
 */
export function post(
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<PostResponse> {
  const target = new URL(url);
  // Not a static import: the ES module namespace of node:http evaluates its
  // lazy WebSocket exports, which loads undici after all (11 MB).
  const { request } = process.getBuiltinModule(
    target.protocol === 'https:' ? 'node:https' : 'node:http',
  );
  const payload = Buffer.from(body, 'utf8');
  return new Promise((resolve, reject) => {
    const fail = (error: Error) => {
      disarm(timer);
      reject(error);
    };
    const req = request(
      target,
      {
        method: 'POST',
        agent: false,
        headers: { ...headers, 'content-length': String(payload.length) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        // A connection dropped after the headers fails the response, not the request.
        res.on('error', fail);
        res.on('end', () => {
          disarm(timer);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    const timer = setTimeout(() => {
      req.destroy(new TimeoutError(`No response within ${String(timeoutMs)} ms.`));
    }, timeoutMs);
    req.on('error', fail);
    req.end(payload);
  });
}

/**
 * Clears `timer` so that it cannot wake the process. clearTimeout alone leaves
 * Node's one libuv timer armed for the cleared expiry, so the process still
 * wakes then, finds nothing due, and only then arms for the next timer. For a
 * request that is 60 s into the 300 s wait between passes. A 0 ms timer moves
 * that wake to now, inside the pass.
 */
function disarm(timer: NodeJS.Timeout): void {
  clearTimeout(timer);
  setTimeout(() => undefined, 0);
}
