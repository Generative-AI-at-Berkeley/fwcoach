import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EventType, Harness } from '@fwcoach/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CANARY,
  CursorStateFixture,
  fakeId,
  fillSynthetic,
  writeWorkspace,
} from '../../../scripts/cursor-state-db.js';
import { normalize } from '../../normalize/normalizer.js';
import { applyPolicy, ContentLevel } from '../../policy/content-level.js';
import type { CollectResult, Cursor, Observation } from '../types.js';
import { CursorAdapter, type CursorOptions } from './index.js';
import { FORMAT } from './values.js';

const SESSION = fakeId(1);
const ctx = { harness: Harness.Cursor, harnessVersion: null, agentVersion: '0.1.0', deviceId: 'd' };

let userDir: string;
let fixture: CursorStateFixture;
const warn = vi.fn();

beforeEach(() => {
  userDir = mkdtempSync(join(tmpdir(), 'fwcoach-cursor-'));
  fixture = new CursorStateFixture(userDir);
  warn.mockReset();
});

afterEach(() => {
  fixture.close();
  rmSync(userDir, { recursive: true, force: true });
});

function adapter(options: CursorOptions = {}) {
  return new CursorAdapter({ userDir, logger: { warn }, ...options });
}

function collect(since?: Cursor, options: CursorOptions = {}): Promise<CollectResult> {
  return adapter(options).collect({ since, signal: new AbortController().signal });
}

const types = (observations: Observation[]) => observations.map((o) => o.type);

/** One session with an edit, a failed tool, a call still running and a plain message. */
function writeSession() {
  fixture.composer(SESSION, { bubbles: [fakeId(10), fakeId(11)], workspace: true, loopCount: 2 });
  fixture.bubble(SESSION, fakeId(10), { type: 1 });
  fixture.bubble(SESSION, fakeId(11), {
    createdAt: '2026-10-07T11:41:00.000Z',
    tool: { name: 'edit_file_v2', status: 'completed', toolCallId: 'tool_edit_1' },
  });
  fixture.toolResult('tool_edit_1', { linesAdded: 12, linesRemoved: 3 });
  fixture.bubble(SESSION, fakeId(12), {
    tool: { name: 'run_terminal_command_v2', status: 'error', toolCallId: 'tool_run_1' },
  });
  fixture.bubble(SESSION, fakeId(13), {
    tool: { name: 'read_file_v2', status: 'loading', toolCallId: 'tool_read_1' },
  });
  fixture.bubble(SESSION, fakeId(14), {
    tool: { name: 'read_file_v2', status: 'completed', toolCallId: 'tool_read_2' },
  });
}

describe('CursorAdapter.detect', () => {
  it('is not installed when there is no state.vscdb', async () => {
    const elsewhere = new CursorAdapter({ userDir: join(userDir, 'missing') });
    expect(await elsewhere.detect()).toEqual({ installed: false, formats: [], warnings: [] });
  });

  it('names the layout when cursorDiskKV is there', async () => {
    writeSession();
    expect(await adapter().detect()).toEqual({ installed: true, formats: [FORMAT], warnings: [] });
  });

  it('warns and reads nothing when the table is missing', async () => {
    fixture.exec('DROP TABLE cursorDiskKV');
    const detected = await adapter().detect();
    expect(detected.formats).toEqual([]);
    expect(detected.warnings).toHaveLength(1);
    expect(detected.warnings[0]).toContain('docs/formats/cursor.md');
    expect((await collect()).observations).toEqual([]);
  });

  it('warns and does not throw when the file is not a database', async () => {
    const broken = join(userDir, 'broken');
    mkdirSync(join(broken, 'globalStorage'), { recursive: true });
    writeFileSync(join(broken, 'globalStorage', 'state.vscdb'), 'not a database, long enough');
    const detected = await new CursorAdapter({ userDir: broken }).detect();
    expect(detected).toMatchObject({ installed: true, formats: [] });
    expect(detected.warnings).toHaveLength(1);
    const collected = await new CursorAdapter({ userDir: broken, logger: { warn } }).collect({
      since: undefined,
      signal: new AbortController().signal,
    });
    expect(collected).toEqual({ observations: [], cursor: {} });
    expect(warn).toHaveBeenCalledOnce();
  });

  it('reads a record version it was not checked against, and says so', async () => {
    fixture.composer(SESSION, { bubbles: [fakeId(10)], version: 99 });
    fixture.bubble(SESSION, fakeId(10), {
      version: 98,
      tool: { name: 'read_file_v2', status: 'completed', toolCallId: 'tool_read_1' },
    });
    const detected = await adapter().detect();
    expect(detected.formats).toEqual([FORMAT]);
    expect(detected.warnings.join(' ')).toContain('version 99');
    expect(detected.warnings.join(' ')).toContain('version 98');
    const reader = adapter();
    const pass = await reader.collect({ since: undefined, signal: new AbortController().signal });
    expect(types(pass.observations)).toEqual([EventType.SessionStart, EventType.PostToolUse]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ record: 'session', version: 99 }),
      expect.any(String),
    );
  });

  it('reports the legacy inline layout and does not read it', async () => {
    fixture.composer(SESSION, { extra: { conversation: [{ bubbleId: fakeId(10), type: 1 }] } });
    const detected = await adapter().detect();
    expect(detected.warnings.join(' ')).toContain('older Cursor');
    expect((await collect()).observations).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ legacyInline: 1 }),
      expect.any(String),
    );
  });
});

describe('CursorAdapter.collect', () => {
  it('maps a session to events and leaves out what is not finished', async () => {
    writeSession();
    const { observations } = await collect();
    expect(types(observations)).toEqual([
      EventType.SessionStart,
      EventType.PostToolUse,
      EventType.ToolFailed,
      EventType.PostToolUse,
    ]);
    const [start, edit, failed, read] = observations;
    expect(start).toMatchObject({
      occurredAt: '2026-10-07T11:40:00.000Z',
      session: { sessionId: SESSION, conversationId: SESSION },
      model: { name: 'default' },
      repoName: 'example-repo',
      data: {},
    });
    expect(edit).toMatchObject({
      occurredAt: '2026-10-07T11:41:00.000Z',
      data: { artifacts: [], tool: { name: 'edit_file_v2' } },
      edit: { lines_added: 12, lines_removed: 3 },
    });
    expect(failed?.data).toEqual({ tool: { name: 'run_terminal_command_v2' } });
    expect(read?.data).toEqual({ artifacts: [], tool: { name: 'read_file_v2' } });
    expect(read).not.toHaveProperty('edit');
  });

  it('makes valid cursor events that carry no content at L1 or L0', async () => {
    writeSession();
    fixture.bubble(SESSION, fakeId(15), { tokens: { inputTokens: 900, outputTokens: 40 } });
    const { observations } = await collect();
    expect(observations.length).toBeGreaterThan(0);
    for (const observation of observations) {
      const event = normalize(observation, ctx);
      expect(event.source.ide).toBe('cursor');
      expect(event.ext.fwcoach?.harness).toBeUndefined();
      expect(JSON.stringify(event)).not.toContain(CANARY);
      for (const level of [ContentLevel.L0, ContentLevel.L1]) {
        expect(applyPolicy(event, level).action).toBe('send');
      }
    }
    const edit = observations.find((o) => o.edit !== undefined);
    expect(edit && normalize(edit, ctx).ext.fwcoach?.edit).toEqual({
      lines_added: 12,
      lines_removed: 3,
    });
  });

  it('keeps the tool IDs the IDE records at L1', async () => {
    writeSession();
    const { observations } = await collect();
    const names = observations.flatMap((observation) => {
      const result = applyPolicy(normalize(observation, ctx), ContentLevel.L1);
      if (result.action !== 'send') throw new Error(`dropped: ${result.reason}`);
      const tool = (result.event.data as { tool?: { name?: string } }).tool;
      return tool?.name === undefined ? [] : [tool.name];
    });
    expect(names).toEqual(['edit_file_v2', 'run_terminal_command_v2', 'read_file_v2']);
  });

  it('gives the same event IDs when the same rows are read again', async () => {
    writeSession();
    const ids = async () =>
      (await collect()).observations.map((o) => normalize(o, ctx).event_id).sort();
    const first = await ids();
    expect(new Set(first).size).toBe(first.length);
    expect(await ids()).toEqual(first);
  });

  it('sends tokens only where Cursor recorded them', async () => {
    fixture.composer(SESSION, { bubbles: [fakeId(10), fakeId(11)], loopCount: 2 });
    fixture.bubble(SESSION, fakeId(10), { tokens: { inputTokens: 0, outputTokens: 0 } });
    fixture.bubble(SESSION, fakeId(11), { tokens: { inputTokens: 1500, outputTokens: 0 } });
    const usage = (await collect()).observations.filter((o) => o.type === EventType.TokenUsage);
    expect(usage).toHaveLength(1);
    expect(usage[0]?.data).toEqual({
      generation: { id: fakeId(11), loop_count: 2, status: 'completed' },
      tokens: { input: 1500, output: 0 },
    });
  });

  it('leaves loop_count out when the session record is gone', async () => {
    fixture.bubble(SESSION, fakeId(11), { tokens: { inputTokens: 10, outputTokens: 5 } });
    const [usage] = (await collect()).observations;
    expect(usage?.data).toEqual({
      generation: { id: fakeId(11), status: 'completed' },
      tokens: { input: 10, output: 5 },
    });
    expect(usage && normalize(usage, ctx).event_type).toBe(EventType.TokenUsage);
  });

  it('makes no event for a draft', async () => {
    fixture.composer(SESSION);
    expect((await collect()).observations).toEqual([]);
  });

  it('skips a row that is not JSON and keeps going', async () => {
    fixture.put(`bubbleId:${SESSION}:${fakeId(9)}`, '{"_v":3,"type":2,"createdAt":');
    fixture.put(`bubbleId:has/a/slash:${fakeId(8)}`, '{}');
    writeSession();
    const { observations } = await collect();
    expect(types(observations)).toContain(EventType.PostToolUse);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ malformed: 2 }),
      expect.any(String),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('slash');
  });

  it('never loads a tool result that has nothing to read, however large', async () => {
    writeSession();
    fixture.put('agentKv:blob:big', Buffer.alloc(9 * 1024 * 1024, 0x41));
    const { observations } = await collect();
    expect(observations.filter((o) => o.edit !== undefined)).toHaveLength(1);
  });
});

describe('CursorAdapter subagents', () => {
  const CHILD = fakeId(2);

  function writeChild() {
    fixture.composer(CHILD, { bubbles: [fakeId(20)], subagentOf: { parent: SESSION } });
    fixture.bubble(CHILD, fakeId(20), {
      tool: { name: 'read_file_v2', status: 'completed', toolCallId: 'tool_read_c' },
    });
  }

  it('reports the run on the parent and rolls its events into the parent session', async () => {
    fixture.composer(SESSION, { bubbles: [fakeId(10)] });
    fixture.bubble(SESSION, fakeId(10), {
      tool: {
        name: 'task_v2',
        status: 'completed',
        toolCallId: 'tool_task_1',
        subagent: { type: 'explore', model: 'example-model', status: 'success' },
      },
    });
    fixture.toolResult('tool_task_1', { agentId: CHILD, durationMs: '4200' });
    writeChild();
    const { observations } = await collect();
    expect(types(observations)).toEqual([
      EventType.SessionStart,
      EventType.AgentInvoked,
      EventType.PostToolUse,
    ]);
    expect(observations[1]?.data).toEqual({
      artifact: { name: 'explore', type: 'agents', resolved: true },
      invocation: { source: 'tool' },
      tool: { name: 'task_v2' },
      subagent: { duration_ms: 4200, model: 'example-model', status: 'success' },
    });
    expect(observations[2]).toMatchObject({
      session: { sessionId: SESSION, conversationId: CHILD },
      subagent: { parentSessionId: SESSION, subagentId: CHILD },
    });
    const invoked = applyPolicy(normalize(observations[1]!, ctx), ContentLevel.L1);
    expect(invoked.action === 'send' && invoked.event.data).toMatchObject({
      tool: { name: 'task_v2' },
    });
    for (const observation of observations) {
      expect(JSON.stringify(normalize(observation, ctx))).not.toContain(CANARY);
    }
  });

  it('reports an orphan as its own session, never under the missing parent', async () => {
    writeChild();
    const { observations } = await collect();
    expect(types(observations)).toEqual([EventType.SessionStart, EventType.PostToolUse]);
    for (const observation of observations) {
      expect(observation.session.sessionId).toBe(`${SESSION}:agent-${CHILD}`);
      expect(observation.subagent).toEqual({ subagentId: CHILD, orphan: true });
      const event = normalize(observation, ctx);
      expect(event.ext.fwcoach).toMatchObject({ is_subagent: true, orphan: true });
      expect(event.ext.fwcoach).not.toHaveProperty('parent_session_id');
    }
  });

  it('reports bubbles with no session record as their own session', async () => {
    // Some composer and tool call IDs are two IDs joined by a newline.
    fixture.bubble('synthetic-run_A\nsynthetic_B', fakeId(30), {
      tool: { name: 'edit_file_v2', status: 'completed', toolCallId: 'call_1\nfc_1' },
    });
    fixture.toolResult('call_1\nfc_1', { linesAdded: 2, linesRemoved: 1 });
    const [only] = (await collect()).observations;
    expect(only?.session.sessionId).toBe('synthetic-run_A:synthetic_B');
    expect(only?.edit).toEqual({ lines_added: 2, lines_removed: 1 });
    expect(only).not.toHaveProperty('subagent');
    expect(only).not.toHaveProperty('model');
    expect(only && JSON.stringify(normalize(only, ctx))).not.toContain('call_1');
  });
});

describe('CursorAdapter workspaces', () => {
  const repoNames = (observations: Observation[]) => observations.map((o) => o.repoName);

  function writeUnnamedSession() {
    fixture.composer(SESSION, { bubbles: [fakeId(10)] });
    fixture.bubble(SESSION, fakeId(10), {
      tool: { name: 'read_file_v2', status: 'completed', toolCallId: 'tool_read_1' },
    });
  }

  it('names the workspace from workspaceStorage when the session record has none', async () => {
    writeWorkspace(userDir, 'a1', { folder: `file:///home/dev/${CANARY}-dir/other%20repo` }, [
      SESSION,
    ]);
    writeUnnamedSession();
    const { observations } = await collect();
    expect(repoNames(observations)).toEqual(['other repo', 'other repo']);
    for (const observation of observations) {
      expect(JSON.stringify(normalize(observation, ctx))).not.toContain(CANARY);
    }
  });

  it('keeps the workspace the session record names', async () => {
    writeWorkspace(userDir, 'a1', { folder: 'file:///home/dev/other-repo' }, [SESSION]);
    writeSession();
    const { observations } = await collect();
    expect(new Set(repoNames(observations))).toEqual(new Set(['example-repo']));
  });

  it('names a subagent run from its parent workspace', async () => {
    const child = fakeId(2);
    writeWorkspace(userDir, 'a1', { folder: 'file:///home/dev/other-repo' }, [SESSION]);
    fixture.composer(SESSION, { bubbles: [fakeId(10)] });
    fixture.composer(child, { bubbles: [fakeId(20)], subagentOf: { parent: SESSION } });
    fixture.bubble(child, fakeId(20), {
      tool: { name: 'read_file_v2', status: 'completed', toolCallId: 'tool_read_c' },
    });
    const { observations } = await collect();
    expect(repoNames(observations)).toEqual(['other-repo', 'other-repo']);
  });

  it('leaves the name out for a multi-root workspace or a session in no workspace', async () => {
    writeWorkspace(userDir, 'a1', { workspace: 'file:///home/dev/two.code-workspace' }, [SESSION]);
    writeUnnamedSession();
    fixture.composer(fakeId(3), { bubbles: [fakeId(30)] });
    const { observations } = await collect();
    expect(observations.length).toBeGreaterThan(0);
    for (const observation of observations) expect(observation).not.toHaveProperty('repoName');
  });

  it('skips a workspace database it cannot read and names the rest', async () => {
    writeWorkspace(userDir, 'a1', { folder: 'file:///home/dev/other-repo' }, [SESSION]);
    mkdirSync(join(userDir, 'workspaceStorage', 'b2'), { recursive: true });
    writeFileSync(
      join(userDir, 'workspaceStorage', 'b2', 'workspace.json'),
      JSON.stringify({ folder: `file:///home/dev/${CANARY}-repo` }),
    );
    writeFileSync(join(userDir, 'workspaceStorage', 'b2', 'state.vscdb'), 'not a database');
    mkdirSync(join(userDir, 'workspaceStorage', 'c3'), { recursive: true });
    writeFileSync(join(userDir, 'workspaceStorage', 'c3', 'workspace.json'), '{"folder":');
    writeUnnamedSession();
    const { observations } = await collect();
    expect(repoNames(observations)).toEqual(['other-repo', 'other-repo']);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ unreadableWorkspaces: 1 }),
      expect.any(String),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(CANARY);
  });

  it('picks up a workspace that lists the session after an earlier pass', async () => {
    writeUnnamedSession();
    const cursorAdapter = adapter();
    const signal = new AbortController().signal;
    const first = await cursorAdapter.collect({ since: undefined, signal });
    expect(repoNames(first.observations)).toEqual([undefined, undefined]);
    writeWorkspace(userDir, 'a1', { folder: 'file:///home/dev/other-repo' }, [SESSION]);
    fixture.bubble(SESSION, fakeId(11), {
      tool: { name: 'read_file_v2', status: 'completed', toolCallId: 'tool_read_2' },
    });
    const second = await cursorAdapter.collect({ since: first.cursor, signal });
    expect(repoNames(second.observations)).toEqual(['other-repo']);
  });
});

describe('CursorAdapter incremental reads', () => {
  it('reads nothing when nothing was written', async () => {
    writeSession();
    const first = await collect();
    const second = await collect(first.cursor);
    expect(second).toEqual({ observations: [], cursor: first.cursor });
  });

  it('reads only rows written since the cursor', async () => {
    writeSession();
    const first = await collect();
    fixture.bubble(SESSION, fakeId(40), {
      tool: { name: 'glob_file_search', status: 'completed', toolCallId: 'tool_glob_1' },
    });
    const second = await collect(first.cursor);
    expect(second.observations.map((o) => o.sourceKey)).toEqual([[SESSION, fakeId(40)]]);
  });

  it('reads a row again when Cursor rewrites it', async () => {
    writeSession();
    const running = { name: 'read_file_v2', status: 'loading', toolCallId: 'tool_read_9' };
    const done = { ...running, status: 'completed' };

    // A rewrite moves the row to a new rowid, even when it was the newest row.
    const before = fixture.bubble(SESSION, fakeId(41), { tool: running });
    const first = await collect();
    expect(first.cursor['rowid']).toBe(before);
    expect(fixture.bubble(SESSION, fakeId(41), { tool: done })).toBeGreaterThan(before);
    const second = await collect(first.cursor);
    expect(second.observations.map((o) => o.sourceKey)).toEqual([[SESSION, fakeId(41)]]);

    // An older row is rewritten after newer ones were added.
    fixture.bubble(SESSION, fakeId(42), { tool: running });
    const third = await collect(second.cursor);
    fixture.bubble(SESSION, fakeId(43), { type: 1 });
    fixture.bubble(SESSION, fakeId(42), { tool: done });
    const fourth = await collect(third.cursor);
    expect(fourth.observations.map((o) => o.sourceKey)).toEqual([[SESSION, fakeId(42)]]);
  });

  it('reads the newest row again when it is deleted and written back in place', async () => {
    writeSession();
    const running = { name: 'read_file_v2', status: 'loading', toolCallId: 'tool_read_9' };
    const key = `bubbleId:${SESSION}:${fakeId(41)}`;
    const before = fixture.bubble(SESSION, fakeId(41), { tool: running });
    const first = await collect();
    fixture.remove(key);
    expect(fixture.bubble(SESSION, fakeId(41), { tool: { ...running, status: 'completed' } })).toBe(
      before,
    );
    const second = await collect(first.cursor);
    expect(second.observations.map((o) => o.sourceKey)).toEqual([[SESSION, fakeId(41)]]);
  });

  it('starts over when the newest rowid was taken by another row', async () => {
    writeSession();
    const last = fixture.bubble(SESSION, fakeId(41), { type: 1 });
    const first = await collect();
    fixture.remove(`bubbleId:${SESSION}:${fakeId(41)}`);
    expect(fixture.bubble(SESSION, fakeId(44), { type: 1 })).toBe(last);
    expect((await collect(first.cursor)).observations).toEqual(first.observations);
  });

  it('starts over when the rows were renumbered', async () => {
    for (let i = 0; i < 50; i += 1) fixture.binaryBlob(i);
    writeSession();
    const first = await collect();
    // SQLite does not promise to keep rowids across a vacuum. Rebuilding the
    // table is what a renumbering vacuum does: same rows, packed from 1.
    fixture.exec(`
      DELETE FROM cursorDiskKV WHERE key LIKE 'agentKv:blob:%' AND rowid <= 50;
      CREATE TABLE packed AS SELECT key, value FROM cursorDiskKV ORDER BY rowid;
      DELETE FROM cursorDiskKV;
      INSERT INTO cursorDiskKV (key, value) SELECT key, value FROM packed ORDER BY rowid;
      DROP TABLE packed;
    `);
    for (let i = 0; i < 80; i += 1) fixture.binaryBlob(1000 + i);
    const again = await collect(first.cursor);
    expect(again.observations).toEqual(first.observations);
  });

  // More than ten passes over the table. CI runners take over the 5 s default.
  it('catches up a large table over several passes with the same result', async () => {
    for (let s = 0; s < 6; s += 1) {
      const session = fakeId(100 + s);
      const bubbles = Array.from({ length: 40 }, (_, b) => fakeId(1000 + s * 100 + b));
      fixture.composer(session, { bubbles });
      for (const [b, bubbleId] of bubbles.entries()) {
        const toolCallId = `tool_${String(s)}_${String(b)}`;
        fixture.bubble(session, bubbleId, {
          tool: { name: 'edit_file_v2', status: 'completed', toolCallId },
        });
        fixture.binaryBlob(s * 100 + b);
        fixture.toolResult(toolCallId, { linesAdded: b, linesRemoved: s });
      }
    }
    const whole = await collect();
    expect(whole.observations).toHaveLength(6 + 240);

    const pieces: Observation[] = [];
    let cursor: Cursor | undefined;
    let passes = 0;
    for (;;) {
      const pass = await collect(cursor, { maxRows: 50, joinWindow: 10 });
      if (pass.observations.length === 0 && passes > 0) break;
      for (const observation of pass.observations) pieces.push(observation);
      cursor = pass.cursor;
      passes += 1;
    }
    expect(passes).toBeGreaterThan(10);
    expect(pieces).toEqual(whole.observations);
    expect(pieces.every((o) => o.type !== EventType.PostToolUse || o.edit !== undefined)).toBe(
      true,
    );
  }, 30_000);

  // The benchmark database (scripts/bench-cursor.ts) is built by fillSynthetic.
  // This checks a small one parses whole, so the timings measure real work.
  it.each([13, 16])(
    'reads every session of a generated database with composer version %i',
    async (composerVersion) => {
      fixture.close();
      rmSync(userDir, { recursive: true, force: true });
      const filled = fillSynthetic(userDir, {
        targetBytes: 200_000,
        composerVersion,
        bubblesPerSession: 20,
        paddingPerBubble: 512,
      });
      fixture = new CursorStateFixture(userDir);
      const seen: Observation[] = [];
      let cursor: Cursor | undefined;
      for (let passes = 0; passes < 1_000; passes += 1) {
        const pass = await collect(cursor, { maxRows: 100, joinWindow: 20 });
        for (const observation of pass.observations) seen.push(observation);
        if (JSON.stringify(pass.cursor) === JSON.stringify(cursor)) break;
        cursor = pass.cursor;
      }
      const count = (type: string) => seen.filter((o) => o.type === type).length;
      expect(filled.sessions).toBeGreaterThan(3);
      expect(count(EventType.SessionStart)).toBe(filled.sessions);
      // Bubbles 9 and 19 are edits, and 1, 5, 9, 13 and 17 carry tokens.
      expect(count(EventType.PostToolUse)).toBe(filled.sessions * 2);
      expect(count(EventType.TokenUsage)).toBe(filled.sessions * 5);
      expect(seen.every((o) => o.type !== EventType.PostToolUse || o.edit !== undefined)).toBe(
        true,
      );
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it('stops at an abort and picks up from there', async () => {
    writeSession();
    const aborted = new AbortController();
    aborted.abort();
    const stopped = await adapter().collect({ since: undefined, signal: aborted.signal });
    expect(stopped.observations).toEqual([]);
    expect((await collect(stopped.cursor)).observations).toHaveLength(4);
  });
});

describe('CursorAdapter agentKv join', () => {
  const edit = { name: 'edit_file_v2', status: 'completed', toolCallId: 'tool_edit_late' };

  it('holds a finished edit at the end of the table until its result is written', async () => {
    fixture.composer(SESSION, { bubbles: [fakeId(10)] });
    fixture.bubble(SESSION, fakeId(10), { tool: edit });
    const first = await collect();
    expect(types(first.observations)).toEqual([EventType.SessionStart]);

    fixture.toolResult('tool_edit_late', { linesAdded: 5, linesRemoved: 0 });
    const second = await collect(first.cursor);
    expect(second.observations).toHaveLength(1);
    expect(second.observations[0]?.edit).toEqual({ lines_added: 5, lines_removed: 0 });
  });

  it('sends the edit without counts when the result never comes', async () => {
    fixture.composer(SESSION, { bubbles: [fakeId(10)] });
    fixture.bubble(SESSION, fakeId(10), { tool: edit });
    let pass = await collect();
    let passes = 1;
    while (!types(pass.observations).includes(EventType.PostToolUse)) {
      pass = await collect(pass.cursor);
      passes += 1;
      expect(passes).toBeLessThan(10);
    }
    expect(passes).toBe(4);
    const sent = pass.observations.find((o) => o.type === EventType.PostToolUse);
    expect(sent).not.toHaveProperty('edit');
    expect(sent && normalize(sent, ctx).ext).toEqual({});
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ unjoined: 1 }), expect.any(String));
    expect((await collect(pass.cursor)).observations).toEqual([]);
  });
});

describe('CursorAdapter reads without touching the file', () => {
  const workspaceDb = () => join(userDir, 'workspaceStorage', 'a1', 'state.vscdb');
  const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
  const snapshot = () => ({
    files: readdirSync(join(userDir, 'globalStorage')).sort(),
    workspaceFiles: readdirSync(join(userDir, 'workspaceStorage', 'a1')).sort(),
    sha256: sha256(fixture.path),
    workspaceSha256: sha256(workspaceDb()),
  });

  it('leaves the databases and their folders byte for byte as they were', async () => {
    writeWorkspace(userDir, 'a1', { folder: 'file:///home/dev/other-repo' }, [fakeId(3)]);
    writeSession();
    fixture.composer(fakeId(3), { bubbles: [fakeId(30)] });
    const before = snapshot();
    await adapter().detect();
    const first = await collect();
    expect(first.observations.some((o) => o.repoName === 'other-repo')).toBe(true);
    await collect(first.cursor);
    expect(snapshot()).toEqual(before);
    expect(before.files).toEqual(['state.vscdb']);
    expect(before.workspaceFiles).toEqual(['state.vscdb', 'workspace.json']);
  });

  it('reads while Cursor holds the write lock, and does not block it', async () => {
    writeSession();
    fixture.exec('BEGIN EXCLUSIVE');
    const { observations } = await collect();
    expect(observations).toHaveLength(4);
    fixture.exec('COMMIT');
  });
});
