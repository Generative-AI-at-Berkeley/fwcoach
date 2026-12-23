import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { EventType, Harness } from '@fwcoach/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CursorStateFixture, fakeId } from '../../../scripts/cursor-state-db.js';
import { normalize } from '../../normalize/normalizer.js';
import { applyPolicy, ContentLevel } from '../../policy/content-level.js';
import type { Cursor, Observation } from '../types.js';
import { CursorAgentAdapter } from './index.js';

// Synthetic transcripts in the layout of docs/formats/cursor.md, written at
// test time. Every content field holds CANARY, so a test can check none gets out.
const CANARY = 'CANARY';
const PROJECT = `home-dev-${CANARY}-dir-example-repo`;
const SESSION = '00000000-0000-4000-8000-0000000000a1';
const RUN = '00000000-0000-4000-8000-0000000000b1';
const ctx = {
  harness: Harness.CursorAgent,
  harnessVersion: null,
  agentVersion: '0.1.0',
  deviceId: 'd',
};

const text = (role: string) =>
  JSON.stringify({
    role,
    message: { content: [{ type: 'text', text: `${CANARY} prompt or response text` }] },
  });
const toolUse = (name: string, input: Record<string, unknown> = {}) =>
  JSON.stringify({
    role: 'assistant',
    message: {
      content: [
        { type: 'text', text: `${CANARY} response text` },
        {
          type: 'tool_use',
          name,
          input: { path: `/home/dev/${CANARY}-dir/file.ts`, command: CANARY, ...input },
        },
      ],
    },
  });

let root: string;
const warn = vi.fn();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fwcoach-cursor-agent-'));
  warn.mockReset();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function transcript(relative: string): string {
  const path = join(root, 'projects', PROJECT, 'agent-transcripts', relative);
  mkdirSync(dirname(path), { recursive: true });
  return path;
}

function write(relative: string, lines: string[]): string {
  const path = transcript(relative);
  writeFileSync(path, lines.map((line) => `${line}\n`).join(''));
  return path;
}

// The IDE's user folder. Empty unless a test writes an IDE database there.
const ideDir = () => join(root, 'ide');

function adapter(chunkBytes?: number) {
  return new CursorAgentAdapter({
    root,
    ideUserDir: ideDir(),
    logger: { warn },
    ...(chunkBytes && { chunkBytes }),
  });
}

function collect(since?: Cursor, chunkBytes?: number) {
  return adapter(chunkBytes).collect({ since, signal: new AbortController().signal });
}

const types = (observations: Observation[]) => observations.map((o) => o.type);
const session = [text('user'), toolUse('Shell'), text('assistant'), toolUse('Write')];

describe('CursorAgentAdapter.detect', () => {
  it('is not installed when no project has transcripts', async () => {
    expect(await adapter().detect()).toEqual({ installed: false, formats: [], warnings: [] });
    // The Cursor IDE makes projects/<project>/ too, with other folders in it.
    mkdirSync(join(root, 'projects', PROJECT, 'canvases'), { recursive: true });
    expect((await adapter().detect()).installed).toBe(false);
  });

  it('names the layout for a flat and for a nested transcript', async () => {
    write(`${SESSION}.jsonl`, session);
    expect(await adapter().detect()).toEqual({
      installed: true,
      formats: ['agent-transcripts-jsonl'],
      warnings: [],
    });
    rmSync(join(root, 'projects'), { recursive: true });
    write(`${SESSION}/${SESSION}.jsonl`, session);
    expect((await adapter().detect()).formats).toEqual(['agent-transcripts-jsonl']);
  });

  it('warns and reads nothing when the transcripts are in another format', async () => {
    write(`${SESSION}.txt`, [`user:\n${CANARY}`]);
    const detected = await adapter().detect();
    expect(detected).toMatchObject({ installed: true, formats: [] });
    expect(detected.warnings[0]).toContain('docs/formats/cursor.md');
    expect((await collect()).observations).toEqual([]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(CANARY);
  });
});

describe('CursorAgentAdapter.collect', () => {
  it('maps a transcript to a session start and one event per tool call', async () => {
    const path = write(`${SESSION}.jsonl`, [
      ...session,
      toolUse('Task', { subagent_type: 'explore', prompt: CANARY }),
    ]);
    const { observations } = await collect();
    expect(types(observations)).toEqual([
      EventType.SessionStart,
      EventType.PostToolUse,
      EventType.PostToolUse,
      EventType.AgentInvoked,
    ]);
    const info = statSync(path);
    expect(observations[0]).toMatchObject({
      session: { sessionId: SESSION },
      sourceKey: [SESSION],
      occurredAt: new Date(Math.min(info.birthtimeMs, info.mtimeMs)).toISOString(),
    });
    expect(observations[1]).toMatchObject({
      sourceKey: [SESSION, 2, 1],
      occurredAt: info.mtime.toISOString(),
      data: { artifacts: [], tool: { name: 'Shell' } },
    });
    expect(observations[3]?.data).toEqual({
      artifact: { name: 'explore', type: 'agents', resolved: true },
      invocation: { source: 'tool' },
      tool: { name: 'Task' },
    });
    expect(observations.every((o) => o.repoName === undefined && o.model === undefined)).toBe(true);
  });

  it('makes valid cursor-agent events with no tokens and no content', async () => {
    write(`${SESSION}.jsonl`, [...session, toolUse('Subagent', { subagent_type: `/${CANARY}` })]);
    const { observations } = await collect();
    expect(types(observations)).not.toContain(EventType.TokenUsage);
    for (const observation of observations) {
      const event = normalize(observation, ctx);
      expect(event.source.ide).toBe('cursor');
      expect(event.ext.fwcoach?.harness).toBe('cursor-agent');
      expect(JSON.stringify(event)).not.toContain(CANARY);
      for (const level of [ContentLevel.L0, ContentLevel.L1]) {
        expect(applyPolicy(event, level).action).toBe('send');
      }
    }
    expect(observations.at(-1)?.data).toMatchObject({
      artifact: { name: 'unknown', resolved: false },
    });
  });

  it('uses a line timestamp when a version writes one', async () => {
    const stamped = {
      ...(JSON.parse(toolUse('Read')) as object),
      timestamp: '2026-10-07T11:40:19Z',
    };
    write(`${SESSION}.jsonl`, [JSON.stringify(stamped)]);
    const { observations } = await collect();
    expect(observations[1]?.occurredAt).toBe('2026-10-07T11:40:19.000Z');
  });

  it('reads only what was appended, and never a half-written line', async () => {
    const path = write(`${SESSION}.jsonl`, session);
    const first = await collect();
    expect(first.observations).toHaveLength(3);
    expect((await collect(first.cursor)).observations).toEqual([]);

    const next = toolUse('Grep');
    appendFileSync(path, next.slice(0, 40));
    expect((await collect(first.cursor)).observations).toEqual([]);
    appendFileSync(path, `${next.slice(40)}\n`);
    const second = await collect(first.cursor);
    expect(second.observations.map((o) => o.sourceKey)).toEqual([[SESSION, 5, 1]]);
  });

  it('gives the same events whatever the read size', async () => {
    write(`${SESSION}.jsonl`, [...session, 'not json', '[1]', ...session]);
    const whole = await collect();
    const small = await collect(undefined, 16);
    expect(small.observations).toEqual(whole.observations);
    expect(whole.observations).toHaveLength(5);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ malformed: 2 }),
      expect.any(String),
    );
    const ids = whole.observations.map((o) => normalize(o, ctx).event_id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('starts again when the file was replaced', async () => {
    const path = write(`${SESSION}.jsonl`, session);
    const first = await collect();
    writeFileSync(path, `${[toolUse('Read'), ...session].join('\n')}\n`);
    const second = await collect(first.cursor);
    expect(types(second.observations)).toEqual([
      EventType.SessionStart,
      EventType.PostToolUse,
      EventType.PostToolUse,
      EventType.PostToolUse,
    ]);
  });

  it('reads a session once when it is there in both layouts', async () => {
    write(`${SESSION}.jsonl`, session);
    write(`${SESSION}/${SESSION}.jsonl`, session);
    expect((await collect()).observations).toHaveLength(3);
  });

  it('skips a file whose name is not an ID', async () => {
    write('not an id.jsonl', session);
    expect((await collect()).observations).toEqual([]);
  });
});

describe('CursorAgentAdapter subagents', () => {
  it('rolls a subagent run into its parent session', async () => {
    write(`${SESSION}/${SESSION}.jsonl`, session);
    write(`${SESSION}/subagents/${RUN}.jsonl`, [text('user'), toolUse('Read')]);
    const { observations } = await collect();
    expect(types(observations)).toEqual([
      EventType.SessionStart,
      EventType.PostToolUse,
      EventType.PostToolUse,
      EventType.PostToolUse,
    ]);
    const run = observations.filter((o) => o.subagent !== undefined);
    expect(run).toHaveLength(1);
    expect(run[0]).toMatchObject({
      session: { sessionId: SESSION },
      subagent: { parentSessionId: SESSION, subagentId: RUN },
      sourceKey: [SESSION, RUN, 2, 1],
    });
  });

  it('reports an orphan as its own session, and keeps it one when the parent shows up', async () => {
    const run = write(`${SESSION}/subagents/${RUN}.jsonl`, [text('user'), toolUse('Read')]);
    const first = await collect();
    expect(types(first.observations)).toEqual([EventType.SessionStart, EventType.PostToolUse]);
    for (const observation of first.observations) {
      expect(observation.session.sessionId).toBe(`${SESSION}:agent-${RUN}`);
      expect(observation.subagent).toEqual({ subagentId: RUN, orphan: true });
      expect(normalize(observation, ctx).ext.fwcoach).toMatchObject({
        harness: 'cursor-agent',
        is_subagent: true,
        orphan: true,
      });
    }

    write(`${SESSION}/${SESSION}.jsonl`, session);
    appendFileSync(run, `${toolUse('Grep')}\n`);
    const second = await collect(first.cursor);
    const late = second.observations.find((o) => o.subagent !== undefined);
    expect(late?.session.sessionId).toBe(`${SESSION}:agent-${RUN}`);
    expect(late?.subagent).toEqual({ subagentId: RUN, orphan: true });
  });
});

describe('CursorAgentAdapter and the Cursor IDE', () => {
  // The IDE writes agent-transcripts for its own chats too, named by composer
  // ID. Those sessions are the Cursor adapter's, so they must not come back
  // here as a second harness.
  const CLI_SESSION = '00000000-0000-4000-8000-0000000000c1';

  function ideSessions(...composerIds: string[]) {
    const ide = new CursorStateFixture(ideDir());
    for (const id of composerIds) ide.composer(id, { bubbles: [fakeId(1)] });
    ide.close();
  }

  it('leaves out transcripts the IDE wrote for its own sessions and their subagents', async () => {
    ideSessions(SESSION, RUN);
    write(`${SESSION}/${SESSION}.jsonl`, session);
    write(`${SESSION}/subagents/${RUN}.jsonl`, [text('user'), toolUse('Read')]);
    write(`${CLI_SESSION}.jsonl`, session);
    const { observations, cursor } = await collect();
    expect(new Set(observations.map((o) => o.session.sessionId))).toEqual(new Set([CLI_SESSION]));
    expect(Object.keys(cursor)).toEqual([`${PROJECT}/${CLI_SESSION}.jsonl`]);
  });

  it('is not installed when every transcript belongs to the IDE', async () => {
    ideSessions(SESSION);
    write(`${SESSION}/${SESSION}.jsonl`, session);
    expect((await adapter().detect()).installed).toBe(false);
  });

  it('leaves out an orphan subagent run whose session is an IDE session', async () => {
    ideSessions(SESSION);
    write(`${SESSION}/subagents/${RUN}.jsonl`, [text('user'), toolUse('Read')]);
    expect((await collect()).observations).toEqual([]);
  });

  it('reads nothing and keeps its place while the IDE database cannot be read', async () => {
    write(`${CLI_SESSION}.jsonl`, session);
    const first = await collect();
    appendFileSync(transcript(`${CLI_SESSION}.jsonl`), `${toolUse('Grep')}\n`);
    mkdirSync(join(ideDir(), 'globalStorage'), { recursive: true });
    writeFileSync(join(ideDir(), 'globalStorage', 'state.vscdb'), 'not a database');
    const blocked = await collect(first.cursor);
    expect(blocked).toEqual({ observations: [], cursor: first.cursor });
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain(root);

    rmSync(join(ideDir(), 'globalStorage', 'state.vscdb'));
    ideSessions(SESSION);
    expect(types((await collect(first.cursor)).observations)).toEqual([EventType.PostToolUse]);
  });
});
