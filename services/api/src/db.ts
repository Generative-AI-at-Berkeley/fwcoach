import pg from 'pg';

import type { Principal } from './auth/principal.js';
import { DbTimeouts } from './config.js';

/**
 * One pool per process, connected as the service user (never the table
 * owner, which bypasses row-level security). Queries are parameterised
 * `client.query(text, values)` only. Never build SQL from request input.
 */
export function createPool(
  databaseUrl: string,
  timeouts: DbTimeouts = DbTimeouts.parse({}),
): pg.Pool {
  return new pg.Pool({
    connectionString: databaseUrl,
    max: 10,
    connectionTimeoutMillis: timeouts.connectionTimeoutMs,
    idleTimeoutMillis: timeouts.idleTimeoutMs,
    // Sent as startup parameters, so every pooled connection has them without
    // a SET on each checkout. A leaked transaction holds row locks and a pool
    // slot; Postgres ends it instead of waiting for us.
    statement_timeout: timeouts.statementTimeoutMs,
    idle_in_transaction_session_timeout: timeouts.idleInTransactionTimeoutMs,
  });
}

/**
 * Runs `fn` in one transaction with the caller's identity set for row-level
 * security. Every read of per-engineer data goes through this.
 *
 * `set_config(..., true)` is `set local`: it ends with the transaction, so a
 * pooled connection never carries one caller's identity into the next
 * request. The access_log write for an individual view happens inside `fn`,
 * so the read and its audit row commit or roll back together.
 *
 * `snapshot` reads every query from one snapshot, read only. `audited` keeps
 * that snapshot but allows the access_log insert, for an aggregate route that
 * may log a small population (access/small-population.ts).
 */
export async function withCaller<T>(
  pool: pg.Pool,
  principal: Principal,
  fn: (client: pg.PoolClient) => Promise<T>,
  { snapshot = false, audited = false }: { snapshot?: boolean; audited?: boolean } = {},
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(
      audited
        ? 'begin isolation level repeatable read'
        : snapshot
          ? 'begin isolation level repeatable read read only'
          : 'begin',
    );
    await client.query("select set_config('app.engineer_id', $1, true)", [principal.engineerId]);
    await client.query("select set_config('app.roles', $1, true)", [principal.roles.join(',')]);
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}
