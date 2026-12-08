import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  ClaudeCodeAdapter,
  InventoryAdapter,
  KiroAdapter,
  defaultScanners,
  normalize,
  skillsCommand,
} from '@fwcoach/collector';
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
    it('AG-4: Kiro credits land as credits, with their source and spend time', async () => {
      const root = join(
        import.meta.dirname,
        '..',
        'packages',
        'collector',
        'fixtures',
        'kiro',
        'normal',
        'kiro',
      );
      const { observations } = await new KiroAdapter({ root }).collect({
        since: undefined,
        signal: new AbortController().signal,
      });
      const ctx = {
        harness: Harness.Kiro,
        harnessVersion: null,
        agentVersion: '0.1.0',
        deviceId: 'dev_E2E_AG4',
      };
      const events = observations.map((o) => normalize(o, ctx));
      const turns = events.filter((e) => e.event_type === EventType.TokenUsage);
      expect(turns.map((e) => e.ext.fwcoach?.credits)).toEqual([
        {
          amount: 0.0668,
          unit: 'credit',
          source: 'kiro:messages.jsonl#usage_summary',
          spent_at: '2026-11-20T10:00:08.000Z',
        },
        {
          amount: 0.4732,
          unit: 'credit',
          source: 'kiro:messages.jsonl#usage_summary',
          spent_at: '2026-11-20T10:10:08.000Z',
        },
      ]);
      // Credits are never turned into tokens: every token class is absent.
      for (const turn of turns) expect(turn.data).toMatchObject({ tokens: {} });

      const res = await upload(events);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({});
    });

    it('AG-4: an installed but never-invoked skill shows as installed with zero invocations', async () => {
      const home = mkdtempSync(join(tmpdir(), 'fwcoach-e2e-ag4-'));
      try {
        // A plugin with two skills, one of them invoked in AG-2's skill fixture session.
        const claude = join(home, '.claude');
        const put = (path: string, text: string) => {
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, text);
        };
        put(
          join(claude, 'settings.json'),
          JSON.stringify({ enabledPlugins: { 'example-plugin@mkt': true } }),
        );
        const skills = join(claude, 'plugins/cache/mkt/example-plugin/1.0.0/skills');
        put(join(skills, 'review/SKILL.md'), '---\nname: review\n---\nReview.\n');
        put(join(skills, 'lint/SKILL.md'), '---\nname: lint\n---\nLint.\n');
        const session = await claudeCodeEvents('skill');

        // Installed: the inventory snapshot carries both skills.
        const [scanner] = defaultScanners({ home });
        const inventory = new InventoryAdapter({ scanner: scanner!, deviceId: 'dev_E2E_AG4' });
        const { observations } = await inventory.collect({
          since: undefined,
          signal: new AbortController().signal,
        });
        const ctx = {
          harness: Harness.ClaudeCode,
          harnessVersion: null,
          agentVersion: '0.1.0',
          deviceId: 'dev_E2E_AG4',
        };
        const snapshot = observations.map((o) => normalize(o, ctx));
        const ids = snapshot.flatMap((e) => e.ext.fwcoach?.skills ?? []).map((s) => s.id);
        expect(ids).toEqual(['example-plugin:lint', 'example-plugin:review']);

        // Zero invocations: nothing in the session names lint, and the local report says so.
        const invoked = session
          .filter((e) => e.event_type === EventType.CommandInvoked)
          .map((e) => (e.data as { artifact: { name: string } }).artifact.name);
        expect(invoked).toContain('example-plugin:review');
        expect(invoked).not.toContain('example-plugin:lint');
        const report = await skillsCommand({
          home,
          workspaceRoots: [],
          signal: new AbortController().signal,
        });
        expect(report).toContain('example-plugin:lint  (plugin)');

        const res = await upload(snapshot);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({});
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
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
