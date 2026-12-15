import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';

import {
  DEVICE_REGISTER_PATH,
  DeviceRegistration,
  decodeBatch,
  encodeBatch,
  Harness,
  OTLP_LOGS_PATH,
  TelemetryEvent,
} from '@fwcoach/contracts';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

const databaseUrl = process.env['DATABASE_URL'];
const ingestUrl = process.env['INGEST_URL'] ?? 'http://localhost:4318';
const require = createRequire(import.meta.url);
const fixture = TelemetryEvent.parse(require('@fwcoach/contracts/fixtures/v2/token_usage.json'));
const run = promisify(execFile);
const rollupDate = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);

// Uploads need a credential from the device flow (BE-1), as a collector's do.
async function registerDevice(): Promise<string> {
  const response = await fetch(`${ingestUrl}${DEVICE_REGISTER_PATH}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer e2e-be3-registration-${randomUUID()}`,
      'content-type': 'application/json',
    },
    body: '{}',
  });
  expect(response.status).toBe(200);
  return DeviceRegistration.parse(await response.json()).credential;
}

async function uploadAndRollUp(pool: pg.Pool, totals: number[]) {
  const engineer = `synthetic-be3-${randomUUID()}`;
  const session = `synthetic-session-${randomUUID()}`;
  const events = totals.map((total, i) =>
    TelemetryEvent.parse({
      ...fixture,
      event_id: randomUUID(),
      occurred_at: `${rollupDate}T01:00:00Z`,
      sent_at: new Date().toISOString(),
      source: { ...fixture.source, ide: Harness.ClaudeCode },
      session: { ...fixture.session, session_id: session },
      data: {
        generation: { id: `generation-${i}`, status: 'completed', loop_count: 1 },
        tokens: { total },
      },
      ext: i === 0 ? {} : { fwcoach: { is_subagent: true, subagent_id: 'synthetic-child' } },
    }),
  );
  const batch = encodeBatch(events, { agentVersion: '0.1.0' });
  const ids = decodeBatch(batch).flatMap((result) => (result.ok ? [result.message.msg_id] : []));
  const worker = new URL(databaseUrl ?? '');
  worker.searchParams.set('options', '-c role=fwcoach_rollup');
  const facts = new pg.Pool({ connectionString: worker.toString() });
  try {
    const credential = await registerDevice();
    const response = await fetch(`${ingestUrl}${OTLP_LOGS_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify(batch),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    // BE-1 owns verified engineer attribution. This fixture associates only
    // the synthetic IDs it submitted until that integration is available.
    const stored = await pool.query(
      'update app.event set engineer_id = $1 where msg_id = any($2::uuid[])',
      [engineer, ids],
    );
    expect(stored.rowCount).toBe(events.length);
    await run('pnpm', ['--filter', '@fwcoach/api', 'job', 'rollup', '--day', rollupDate], {
      env: { ...process.env, ROLLUP_DATABASE_URL: worker.toString() },
      timeout: 60_000,
    });
    const result = await facts.query<{ total: string; child: string | null }>(
      'select tokens_total as total, tokens_subagent as child from app.request_rollup_daily where engineer_id = $1',
      [engineer],
    );
    const sessions = await facts.query<{ session_id: string }>(
      'select session_id from app.session_fact where engineer_id = $1',
      [engineer],
    );
    return { result: result.rows, sessions: sessions.rows, session };
  } finally {
    try {
      await pool.query('delete from app.event where msg_id = any($1::uuid[])', [ids]);
      await pool.query('delete from app.ingest_msg where msg_id = any($1::uuid[])', [ids]);
      await facts.query('delete from app.request_rollup_daily where engineer_id = $1', [engineer]);
      await facts.query('delete from app.session_activity_daily where engineer_id = $1', [
        engineer,
      ]);
    } finally {
      await facts.end();
    }
  }
}

/**
 * The spec 7.7 acceptance run, automated. Assumes the compose stack is up:
 * `docker compose up -d --wait`. AG-1 owns the runner and the synthetic day
 * of traffic every block below starts from.
 *
 * Each todo is one acceptance criterion, tagged with the ticket that owns it.
 * The owner turns it into a real test as part of their ticket. Do not delete one.
 */
describe('end to end', () => {
  describe('collector and ingest', () => {
    it.todo('AG-1: ten synthetic engineers in three departments upload a day of traffic');
    it.todo('AG-1: no event in Postgres carries prompt text or a file path');
    it.todo('BE-1: a replayed batch creates no duplicate rows');
    it.todo('BE-1: an oversized event arrives as event_rejected, and the rest of its batch lands');
  });

  describe('harnesses', () => {
    it.todo('AG-2: a Claude Code session with a subagent lands with the parent link set');
    it.todo('AG-3: Cursor IDE and Cursor Agent sessions land as two separate harnesses');
    it.todo('AG-4: Kiro credits land as credits, with their source and spend time');
    it.todo('AG-4: an installed but never-invoked skill shows as installed with zero invocations');
  });

  describe('rollups and cost', () => {
    describe.runIf(databaseUrl)('BE-3: upload through Postgres rollup', () => {
      const pool = new pg.Pool({ connectionString: databaseUrl });
      afterAll(() => pool.end());

      it('BE-3: daily rollups match the totals of the raw events', async () => {
        const { result } = await uploadAndRollUp(pool, [10]);
        expect(result).toEqual([{ total: '10', child: null }]);
      });

      it('BE-3: subagent tokens count inside the parent session and are broken out', async () => {
        const { result, sessions, session } = await uploadAndRollUp(pool, [100, 30]);
        expect(result).toEqual([{ total: '130', child: '30' }]);
        expect(sessions).toEqual([{ session_id: session }]);
      });
    });
    it.todo('BE-4: cost is null with a reason when no rate exists, never zero');
    it.todo('BE-4: changing a price changes rollup cost and leaves raw events untouched');
    it.todo('BE-4: fleet health shows agent versions and ingest failure rates');
  });

  describe('access', () => {
    it.todo(
      'BE-2: a manager sees their subtree, including the team that moved in the reorg, only from the reorg date',
    );
    it.todo('BE-2: a non-manager gets 403 on another engineer');
    it.todo('BE-2: every individual view writes an access_log row an admin can read');
  });
});
