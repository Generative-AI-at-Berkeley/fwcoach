import pg from 'pg';

interface WarnLogger {
  warn(obj: object, msg: string): void;
}

/**
 * A pool for the event store. A pool that cannot connect fails fast, so a
 * down database becomes a 503 the collector retries instead of a request that
 * hangs until the server timeout.
 *
 * The 'error' listener is required, not optional: pg emits 'error' when an
 * idle client's connection drops (Postgres restarted, or killed the backend).
 * With no listener Node treats it as unhandled and the whole process exits,
 * which turns a database blip into an outage. The pool discards the broken
 * client and the next query opens a fresh one.
 */
export function createPool(connectionString: string, log: WarnLogger): pg.Pool {
  const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 5_000 });
  pool.on('error', (err) => {
    log.warn({ err }, 'idle Postgres connection closed; pool will reconnect');
  });
  return pool;
}
