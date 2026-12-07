import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { ClaudeCodeAdapter, normalize } from '@fwcoach/collector';
import {
  encodeBatch,
  EventType,
  Harness,
  OTLP_LOGS_PATH,
  type TelemetryEvent,
} from '@fwcoach/contracts';
import pg from 'pg';
import { describe, expect, it } from 'vitest';

const ingestUrl = process.env['INGEST_URL'] ?? 'http://localhost:4318';
const dbUrl = process.env['APP_DATABASE_URL'];

async function storesInPostgres(): Promise<boolean> {
  const res = await fetch(`${ingestUrl}/readyz`).catch(() => null);
  if (!res?.ok) return false;
  return ((await res.json()) as { store?: string }).store === 'postgres';
}

// Decided once, before the suite is collected, so a skipped Postgres check
// shows up as skipped in the report instead of passing silently.
const postgres = dbUrl !== undefined && (await storesInPostgres());

const CLAUDE_CODE_FIXTURES = join(
  import.meta.dirname,
  '..',
  'packages',
  'collector',
  'fixtures',
  'claude-code',
);
// Every case folder, like quality.test.ts, so a new case is uploaded too.
const claudeCodeCases = readdirSync(CLAUDE_CODE_FIXTURES, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name);

/** Runs the Claude Code adapter over one synthetic fixture, as the daemon would. */
async function claudeCodeEvents(fixture: string): Promise<TelemetryEvent[]> {
  const root = join(CLAUDE_CODE_FIXTURES, fixture, 'claude');
  const { observations } = await new ClaudeCodeAdapter({ root }).collect({
    since: undefined,
    signal: new AbortController().signal,
  });
  const ctx = {
    harness: Harness.ClaudeCode,
    harnessVersion: null,
    agentVersion: '0.1.0',
    deviceId: 'dev_E2E_AG2',
  };
  return observations.map((o) => normalize(o, ctx));
}

const upload = (events: TelemetryEvent[]) =>
  fetch(`${ingestUrl}${OTLP_LOGS_PATH}`, {
    method: 'POST',
    // A token of its own, so this suite's device never collides with another test's.
    headers: { authorization: 'Bearer e2e_ag2', 'content-type': 'application/json' },
    body: JSON.stringify(encodeBatch(events, { agentVersion: '0.1.0' })),
  });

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
    it('AG-2: a Claude Code session with a subagent lands with the parent link set', async () => {
      const parent = '00000000-0000-4000-8000-0000000000c2';
      const events = await claudeCodeEvents('subagent');
      const sub = events.filter((e) => e.ext.fwcoach?.is_subagent === true);
      expect(sub.length).toBeGreaterThan(0);
      for (const event of sub) {
        expect(event.session.session_id).toBe(parent);
        expect(event.ext.fwcoach).toMatchObject({
          parent_session_id: parent,
          subagent_id: 'a0123456789abcdef',
        });
      }

      const res = await upload(events);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({});
    });

    // ingest-mock runs the memory store in CI, so this needs a stack with
    // Postgres behind it (/readyz says which store is live, see #41).
    it.skipIf(!postgres)('AG-2: subagent events are stored with the parent link', async () => {
      const parent = '00000000-0000-4000-8000-0000000000c2';
      const events = await claudeCodeEvents('subagent');
      const sub = events.filter((e) => e.ext.fwcoach?.is_subagent === true);
      // Uploading again is safe: ingestion de-duplicates on msg_id.
      expect((await upload(events)).status).toBe(200);
      const pool = new pg.Pool({ connectionString: dbUrl });
      try {
        const { rows } = await pool.query<{ session_id: string; payload: unknown }>(
          'select session_id, payload from app.event where msg_id = any($1::uuid[])',
          [sub.map((e) => e.event_id)],
        );
        expect(rows).toHaveLength(sub.length);
        for (const row of rows) {
          expect(row.session_id).toBe(parent);
          expect(JSON.stringify(row.payload)).toContain(`"parent_session_id":"${parent}"`);
        }
      } finally {
        await pool.end();
      }
    });

    it('AG-2: every Claude Code fixture case passes ingest validation with nothing rejected', async () => {
      expect(claudeCodeCases.length).toBeGreaterThan(0);
      const events = (await Promise.all(claudeCodeCases.map(claudeCodeEvents))).flat();
      expect(new Set(events.map((e) => e.event_type))).toEqual(
        new Set([
          EventType.SessionStart,
          EventType.SessionEnd,
          EventType.TokenUsage,
          EventType.PostToolUse,
          EventType.ToolFailed,
          EventType.CommandInvoked,
          EventType.AgentInvoked,
        ]),
      );
      const res = await upload(events);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({});
    });
    it.todo('AG-3: Cursor IDE and Cursor Agent sessions land as two separate harnesses');
    it.todo('AG-4: Kiro credits land as credits, with their source and spend time');
    it.todo('AG-4: an installed but never-invoked skill shows as installed with zero invocations');
  });

  describe('rollups and cost', () => {
    it.todo('BE-3: daily rollups match the totals of the raw events');
    it.todo('BE-3: subagent tokens count inside the parent session and are broken out');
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
