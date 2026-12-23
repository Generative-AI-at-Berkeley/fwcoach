import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { EventType, FIELD_ALLOWLIST, Harness, TelemetryEvent } from '@fwcoach/contracts';
import { describe, expect, it } from 'vitest';

import type { Observation } from '../adapters/types.js';
import { normalize } from '../normalize/normalizer.js';
import { applyPolicy, type ContentLevel, type KnownCatalog } from './content-level.js';

const require = createRequire(import.meta.url);

function fixture(name: string): TelemetryEvent {
  const path = require.resolve(`@fwcoach/contracts/fixtures/v2/${name}.json`);
  return TelemetryEvent.parse(JSON.parse(readFileSync(path, 'utf8')));
}

function sent(
  event: TelemetryEvent,
  level: ContentLevel,
  known?: ReadonlySet<string> | KnownCatalog,
) {
  const result = applyPolicy(event, level, known);
  if (result.action !== 'send') throw new Error(`expected send, got drop: ${result.reason}`);
  return result.event;
}

const FIXTURES = [
  'agent_invoked',
  'api_error',
  'artifact_first_seen',
  'command_invoked',
  'context_compacted',
  'inventory_snapshot',
  'model_fallback',
  'postToolUse',
  'scheduled_task_fired',
  'sessionEnd',
  'sessionStart',
  'stop_hooks_ran',
  'token_usage',
  'tool_failed',
  'turn_completed',
];

// The proposed types carry counts, durations, categories and model IDs only.
const PROPOSED = [
  'api_error',
  'context_compacted',
  'model_fallback',
  'scheduled_task_fired',
  'stop_hooks_ran',
  'turn_completed',
];

// Expected `data` per fixture, written from ADR 0015, not from the tables.
// L0: no names. L1: tool names, catalog names only (none known here, so
// `custom`), failure category. Plugin, BU and version go only with a catalog name.
const EXPECTED_DATA: [string, ContentLevel, unknown][] = [
  [
    'agent_invoked',
    'L0',
    {
      artifact: { name: 'withheld', resolved: false, type: 'agents' },
      invocation: { source: 'tool' },
      subagent: {
        duration_ms: 4685,
        model: 'example-model',
        status: 'completed',
        tokens: 25979,
        tool_calls: 0,
      },
      tool: { name: 'withheld' },
    },
  ],
  [
    'agent_invoked',
    'L1',
    {
      artifact: { name: 'custom', resolved: false, type: 'agents' },
      invocation: { source: 'tool' },
      subagent: {
        duration_ms: 4685,
        model: 'example-model',
        status: 'completed',
        tokens: 25979,
        tool_calls: 0,
      },
      tool: { name: 'Agent' },
    },
  ],
  ['artifact_first_seen', 'L0', { artifact: { name: 'withheld', scope: 'user', type: 'rule' } }],
  ['artifact_first_seen', 'L1', { artifact: { name: 'custom', scope: 'user', type: 'rule' } }],
  [
    'command_invoked',
    'L0',
    {
      artifact: { name: 'withheld', resolved: true, type: 'commands' },
      invocation: { source: 'typed' },
    },
  ],
  [
    'command_invoked',
    'L1',
    {
      artifact: { name: 'custom', resolved: true, type: 'commands' },
      invocation: { source: 'typed' },
    },
  ],
  [
    'postToolUse',
    'L0',
    {
      artifacts: [
        { name: 'withheld', scope: 'repo', type: 'skill' },
        { name: 'withheld', type: 'skill' },
      ],
      tool: { duration_ms: 12, name: 'withheld' },
    },
  ],
  [
    'postToolUse',
    'L1',
    {
      artifacts: [
        { name: 'custom', scope: 'repo', type: 'skill' },
        { name: 'custom', type: 'skill' },
      ],
      tool: { duration_ms: 12, name: 'Read' },
    },
  ],
  ['tool_failed', 'L0', { tool: { duration_ms: 88.833, is_interrupt: false, name: 'withheld' } }],
  [
    'tool_failed',
    'L1',
    { tool: { duration_ms: 88.833, failure_type: 'error', is_interrupt: false, name: 'Shell' } },
  ],
];

// Types with no names in `data`: the same at both levels as in the fixture.
const UNCHANGED_DATA: [string, ContentLevel][] = [
  ['inventory_snapshot', 'L0'],
  ['inventory_snapshot', 'L1'],
  ['sessionEnd', 'L0'],
  ['sessionEnd', 'L1'],
  ['sessionStart', 'L0'],
  ['sessionStart', 'L1'],
  ['token_usage', 'L0'],
  ['token_usage', 'L1'],
  ...PROPOSED.flatMap((name) => [
    [name, 'L0'] as [string, ContentLevel],
    [name, 'L1'] as [string, ContentLevel],
  ]),
];

const CREDITS_EXT = {
  fwcoach: {
    harness: 'kiro',
    is_subagent: true,
    subagent_id: 'sub-1',
    credits: {
      amount: 0.0668,
      unit: 'credit',
      source: 'kiro:messages.jsonl#usage_summary',
      spent_at: '2026-12-01T07:17:56.383Z',
    },
  },
};

const withCredits = () => ({ ...fixture('token_usage'), ext: CREDITS_EXT }) as TelemetryEvent;

const pdlcStage = () =>
  ({
    ...fixture('sessionStart'),
    event_type: 'pdlc_stage_started',
    pdlc: { active: true, stage: 'design-review' },
    data: { stage: 'design-review' },
  }) as TelemetryEvent;

const heartbeat = (data: Record<string, unknown>) =>
  ({ ...fixture('sessionStart'), event_type: 'daemon_heartbeat', data }) as TelemetryEvent;

const HEARTBEAT_DATA = {
  buffer: { events: 12, bytes: 4096, max_bytes: 52_428_800, evicted: 0 },
  dropped: 1,
  upload: { last_success_at: '2026-10-07T11:40:19.000Z', state: 'ok' },
  credential: { state: 'present', expires_at: '2026-10-08T11:40:19.000Z' },
};

describe('applyPolicy allowlist (ADR 0015)', () => {
  it.each(EXPECTED_DATA)('sends only the allowed %s data at %s', (name, level, data) => {
    expect(sent(fixture(name), level).data).toEqual(data);
  });

  it.each(UNCHANGED_DATA)('sends %s data unchanged at %s', (name, level) => {
    const event = fixture(name);
    expect(sent(event, level).data).toEqual(event.data);
  });

  it.each(['L0', 'L1'] as const)('never sends the repo name, at %s', (level) => {
    expect(sent(fixture('agent_invoked'), level).repo).toEqual({ name: null });
  });

  it.each(['L0', 'L1'] as const)(
    'replaces msg, which can carry a name, with the event type at %s',
    (level) => {
      expect(sent(fixture('agent_invoked'), level).msg).toBe('agent_invoked');
    },
  );

  it('keeps the shared blocks the pipeline needs', () => {
    const event = fixture('token_usage');
    const out = sent(event, 'L0');
    expect(out).toMatchObject({
      event_id: event.event_id,
      occurred_at: event.occurred_at,
      sent_at: event.sent_at,
      source: event.source,
      device: event.device,
      session: event.session,
      model: event.model,
      pdlc: { active: false },
      ext: {},
    });
  });

  it.each(FIXTURES.flatMap((name) => [[name, 'L0'] as const, [name, 'L1'] as const]))(
    'still sends a valid v2 event for %s at %s',
    (name, level) => {
      expect(() => TelemetryEvent.parse(sent(fixture(name), level))).not.toThrow();
    },
  );

  it('sends a catalog name, with its plugin, at L1', () => {
    const out = sent(fixture('command_invoked'), 'L1', new Set(['example-command']));
    expect(out.data).toMatchObject({
      artifact: { name: 'example-command', plugin: 'example-plugin' },
    });
  });

  it('withholds a catalog name at L0', () => {
    const out = sent(fixture('agent_invoked'), 'L0', new Set(['general-purpose']));
    expect(out.data).toMatchObject({ artifact: { name: 'withheld' } });
  });

  it('sends an unknown tool failure as other, never its text', () => {
    const event = fixture('tool_failed');
    const leaky = {
      ...event,
      data: { tool: { name: 'Shell', failure_type: 'ENOENT: no such file, open /etc/x' } },
    } as TelemetryEvent;
    expect(sent(leaky, 'L1').data).toEqual({ tool: { name: 'Shell', failure_type: 'other' } });
  });

  it('leaves a missing failure type out rather than calling it other', () => {
    const event = fixture('tool_failed');
    const bare = {
      ...event,
      source: { ...event.source, ide: Harness.ClaudeCode },
      data: { tool: { name: 'Bash' } },
    } as TelemetryEvent;
    expect(sent(bare, 'L1').data).toEqual({ tool: { name: 'Bash' } });
  });

  it('keeps credits and the subagent link in ext', () => {
    expect(sent(withCredits(), 'L0').ext).toEqual(CREDITS_EXT);
  });

  it.each(['L0', 'L1'] as const)('keeps a denial and failure_type denied at %s', (level) => {
    const event = fixture('tool_failed');
    const denied = {
      ...event,
      data: { tool: { name: 'Shell', failure_type: 'denied' } },
      ext: { fwcoach: { denial: { kind: 'permission-rule', before_run: true } } },
    } as TelemetryEvent;
    const out = sent(denied, level);
    expect(out.ext).toEqual(denied.ext);
    expect(out.data).toEqual(
      level === 'L1'
        ? { tool: { name: 'Shell', failure_type: 'denied' } }
        : { tool: { name: 'withheld' } },
    );
  });

  it('keeps the background session kind on any event', () => {
    const event = { ...fixture('sessionStart'), ext: { fwcoach: { session_kind: 'background' } } };
    expect(sent(event as TelemetryEvent, 'L0').ext).toEqual(event.ext);
  });

  it('keeps the API provider and stream abort on token_usage, and withholds a provider that is text', () => {
    const event = fixture('token_usage');
    const ok = {
      ...event,
      ext: { fwcoach: { api_provider: 'customEndpoint', aborted_mid_stream: true } },
    } as TelemetryEvent;
    expect(sent(ok, 'L0').ext).toEqual(ok.ext);
    const leaky = {
      ...event,
      ext: { fwcoach: { api_provider: 'https://CANARY.internal/v1' } },
    } as TelemetryEvent;
    expect(sent(leaky, 'L1').ext).toEqual({ fwcoach: { api_provider: 'withheld' } });
  });

  it('drops a denial or provider on an event type that does not carry it', () => {
    const event = {
      ...fixture('sessionStart'),
      ext: { fwcoach: { denial: { kind: 'cancelled' }, api_provider: 'customEndpoint' } },
    } as TelemetryEvent;
    expect(sent(event, 'L1').ext).toEqual({ fwcoach: {} });
  });

  it.each(['L0', 'L1'] as const)(
    'drops error text, hook commands and prompts slipped into the proposed types at %s',
    (level) => {
      const api = fixture('api_error');
      const leakyApi = {
        ...api,
        data: {
          ...api.data,
          error: { status: 529, message: 'CANARY text', type: 'CANARY error text' },
        },
      } as TelemetryEvent;
      expect(sent(leakyApi, level).data).toEqual({
        ...api.data,
        error: { status: 529, type: 'withheld' },
      });
      const hooks = fixture('stop_hooks_ran');
      const leakyHooks = {
        ...hooks,
        data: { hooks: { count: 1, commands: ['CANARY /home/dev/hook.sh'] } },
      } as unknown as TelemetryEvent;
      expect(sent(leakyHooks, level).data).toEqual({ hooks: { count: 1 } });
      const task = fixture('scheduled_task_fired');
      const leakyTask = {
        ...task,
        data: { scheduled_task: { cron_kind: 'loop', prompt: 'CANARY prompt' } },
      } as unknown as TelemetryEvent;
      expect(sent(leakyTask, level).data).toEqual({ scheduled_task: { cron_kind: 'loop' } });
      const fallback = fixture('model_fallback');
      const leakyFallback = {
        ...fallback,
        data: { fallback: { original_model: 'arn:aws:bedrock:CANARY/profile' } },
      } as TelemetryEvent;
      expect(sent(leakyFallback, level).data).toEqual({ fallback: { original_model: 'withheld' } });
    },
  );

  it('withholds a quota reset that is not a timestamp', () => {
    const api = fixture('api_error');
    const leaky = {
      ...api,
      data: { error: {}, quota: { resets_at: 'CANARY soon' } },
    } as unknown as TelemetryEvent;
    expect(sent(leaky, 'L1').data).toEqual({
      error: {},
      quota: { resets_at: '1970-01-01T00:00:00.000Z' },
    });
  });

  it('withholds text in an allowed field and sends the rest', () => {
    const event = fixture('sessionEnd');
    const leaky = {
      ...event,
      model: { ...event.model, name: 'please summarise the merger memo' },
    } as TelemetryEvent;
    const result = applyPolicy(leaky, 'L1');
    expect(result).toMatchObject({
      action: 'send',
      event: { model: { name: 'withheld' }, data: event.data },
    });
    expect(JSON.stringify(result)).not.toContain('merger');
  });

  it('withholds a path sent as a tool name', () => {
    const event = fixture('tool_failed');
    const leaky = {
      ...event,
      data: { tool: { name: '/Users/someone/bin/tool' } },
    } as TelemetryEvent;
    expect(sent(leaky, 'L1').data).toEqual({ tool: { name: 'withheld' } });
  });

  it('removes pdlc keys and data for the pdlc types until they have tables', () => {
    const out = sent(pdlcStage(), 'L1');
    expect([out.pdlc, out.data]).toEqual([{ active: true }, {}]);
  });
});

function toolEvent(harness: Harness, toolName: string): TelemetryEvent {
  const base = fixture('tool_failed');
  const ide = harness === Harness.CursorAgent ? Harness.Cursor : harness;
  const ext = harness === Harness.CursorAgent ? { fwcoach: { harness } } : {};
  return {
    ...base,
    source: { ...base.source, ide },
    data: { tool: { name: toolName } },
    ext,
  } as TelemetryEvent;
}

const SKILL_HASH = 'c'.repeat(64);
const SKILL_DATE = '2026-11-20T10:00:00.000Z';

// What InventoryAdapter puts on the event, plus the scanner's own fields
// (description, path) in case an adapter ever maps them by mistake.
function inventoryWith(skills: Record<string, unknown>[]): TelemetryEvent {
  const base = fixture('inventory_snapshot');
  return {
    ...base,
    msg: 'inventory snapshot: 3 skills',
    data: {
      inventory: {
        ide: 'claude-code',
        n_plugins: 1,
        rules: { user: 2, plugin: 1, workspace: 0 },
      },
    },
    ext: { fwcoach: { skills } },
  } as unknown as TelemetryEvent;
}

const catalogSkill = {
  id: 'example-plugin:review',
  name: 'review',
  scope: 'plugin',
  plugin: 'example-plugin',
  content_hash: SKILL_HASH,
  modified_at: SKILL_DATE,
};
const customSkills = [
  {
    id: 'CANARY-project-deploy',
    name: 'CANARY-project-deploy',
    scope: 'user',
    plugin: null,
    content_hash: SKILL_HASH,
    modified_at: SKILL_DATE,
    description: 'CANARY description',
    local_path: '/home/dev/CANARY/.claude/skills/deploy/SKILL.md',
  },
  {
    id: 'CANARY-private:triage',
    name: 'triage',
    scope: 'plugin',
    plugin: 'CANARY-private',
    content_hash: SKILL_HASH,
    modified_at: SKILL_DATE,
  },
];
const masked = (scope: string) => ({
  id: 'custom',
  name: 'custom',
  scope,
  plugin: null,
  content_hash: SKILL_HASH,
  modified_at: SKILL_DATE,
});

describe('applyPolicy inventory skills (ADR 0015)', () => {
  const known = new Set(['example-plugin:review']);

  it('sends a catalog skill as it is and a custom one as custom, at L1', () => {
    const out = sent(inventoryWith([catalogSkill, ...customSkills]), 'L1', known);
    expect(out.ext.fwcoach?.skills).toEqual([catalogSkill, masked('user'), masked('plugin')]);
    expect(() => TelemetryEvent.parse(out)).not.toThrow();
  });

  it('sends no custom name, plugin, description or path', () => {
    const out = JSON.stringify(sent(inventoryWith([catalogSkill, ...customSkills]), 'L1', known));
    expect(out).not.toContain('CANARY');
    expect(out).not.toContain('description');
    expect(out).not.toContain('/home/');
  });

  it('masks every skill when no catalog is loaded, as the daemon runs today', () => {
    const out = sent(inventoryWith([catalogSkill]), 'L1');
    expect(out.ext.fwcoach?.skills).toEqual([masked('plugin')]);
  });

  it('sends rule counts for every scope, workspace included, at both levels', () => {
    for (const level of ['L0', 'L1'] as const) {
      expect(sent(inventoryWith([catalogSkill]), level, known).data).toEqual({
        inventory: {
          ide: 'claude-code',
          n_plugins: 1,
          rules: { user: 2, plugin: 1, workspace: 0 },
        },
      });
    }
  });

  it('sends no skill list at L0, where no names go out', () => {
    const out = sent(inventoryWith([catalogSkill, ...customSkills]), 'L0', known);
    expect(out.ext).toEqual({ fwcoach: {} });
    expect(() => TelemetryEvent.parse(out)).not.toThrow();
  });
});

describe('applyPolicy tool names and MCP (ADR 0015)', () => {
  it.each([
    [Harness.ClaudeCode, 'Bash', 'Bash'],
    [Harness.Cursor, 'Shell', 'Shell'],
    [Harness.Cursor, 'mcp_call', 'mcp_call'],
    [Harness.CursorAgent, 'Bash', 'Bash'],
    [Harness.Kiro, 'execute_bash', 'execute_bash'],
    [Harness.Kiro, 'readFile', 'readFile'],
  ] as const)('allows built-in tool %s -> %s at L1', (harness, name, expected) => {
    expect(sent(toolEvent(harness, name), 'L1').data).toEqual({ tool: { name: expected } });
  });

  it.each([
    [Harness.ClaudeCode, 'execute_bash'],
    [Harness.ClaudeCode, 'mcp_call'],
    [Harness.Cursor, 'Bash'],
    [Harness.Kiro, 'Shell'],
  ] as const)(
    'replaces a tool built into another harness (%s: %s) with custom',
    (harness, name) => {
      expect(sent(toolEvent(harness, name), 'L1').data).toEqual({ tool: { name: 'custom' } });
    },
  );

  it.each(['secret_plan.md', 'project_falcon_tool'])(
    'replaces custom tool %s with custom at L1 and withheld at L0',
    (name) => {
      const event = toolEvent(Harness.ClaudeCode, name);
      expect(sent(event, 'L1').data).toEqual({ tool: { name: 'custom' } });
      expect(sent(event, 'L0').data).toEqual({ tool: { name: 'withheld' } });
    },
  );

  it('allows a catalog tool at L1 and withholds it at L0', () => {
    const event = toolEvent(Harness.ClaudeCode, 'internal_linter');
    const known: KnownCatalog = { tools: new Set(['internal_linter']) };
    expect(sent(event, 'L1', known).data).toEqual({ tool: { name: 'internal_linter' } });
    expect(sent(event, 'L0', known).data).toEqual({ tool: { name: 'withheld' } });
  });

  it.each([
    [Harness.ClaudeCode, 'mcp__secret_merger__query'],
    [Harness.ClaudeCode, 'mcp__secret_project'],
    [Harness.ClaudeCode, 'mcp__secret_project__'],
    [Harness.ClaudeCode, 'mcp____tool'],
    [Harness.Kiro, 'mcp_secret_project_query'],
    [Harness.Cursor, 'mcp_secret_project_query'],
    [Harness.Cursor, 'mcp:secret_project:query'],
    [Harness.Cursor, 'MCP:secret_tool'],
  ] as const)('sends uncataloged MCP tool (%s: %s) as mcp:custom at L1', (harness, name) => {
    const event = toolEvent(harness, name);
    expect(sent(event, 'L1').data).toEqual({ tool: { name: 'mcp:custom' } });
    expect(sent(event, 'L0').data).toEqual({ tool: { name: 'withheld' } });
  });

  it.each([
    [Harness.ClaudeCode, 'mcp__github__create_issue', ['github']],
    [Harness.ClaudeCode, 'mcp__aws-docs__search', ['aws-docs']],
    [Harness.ClaudeCode, 'mcp__aws_docs__search', ['aws-docs']],
    [Harness.ClaudeCode, 'mcp__aws-docs__search', ['aws_docs']],
    [Harness.ClaudeCode, 'mcp__plugin_freshworks_jira__get_issue', ['plugin_freshworks_jira']],
    [Harness.Kiro, 'mcp_github_create_issue', ['github']],
    [Harness.Kiro, 'mcp_aws_docs_search_documentation', ['aws-docs']],
    [Harness.Cursor, 'mcp_github_create_issue', ['github']],
    [Harness.Cursor, 'mcp:github:create_issue', ['github']],
  ] as const)(
    'allows MCP tool (%s: %s) when its server is in the catalog',
    (harness, name, servers) => {
      const event = toolEvent(harness, name);
      const known: KnownCatalog = { mcpServers: new Set(servers) };
      expect(sent(event, 'L1', known).data).toEqual({ tool: { name } });
      expect(sent(event, 'L0', known).data).toEqual({ tool: { name: 'withheld' } });
    },
  );

  it.each([
    ['mcp__github_private__query', ['github']],
    ['mcp__plugin_secret_github__query', ['github']],
    ['mcp_github_', ['github']],
  ] as const)(
    'does not match a partial or plugin-wrapped MCP server name (%s)',
    (name, servers) => {
      const known: KnownCatalog = { mcpServers: new Set(servers) };
      const out = sent(toolEvent(Harness.ClaudeCode, name), 'L1', known);
      expect((out.data as { tool: { name: string } }).tool.name).not.toBe(name);
      expect(JSON.stringify(out)).not.toContain('private');
      expect(JSON.stringify(out)).not.toContain('secret');
    },
  );

  it.each([Harness.Kiro, Harness.Cursor])(
    'sends a single-underscore MCP name as mcp:custom when two cataloged servers could split it (%s)',
    (harness) => {
      const known: KnownCatalog = { mcpServers: new Set(['github', 'github_private']) };
      const out = sent(toolEvent(harness, 'mcp_github_private_query'), 'L1', known);
      expect(out.data).toEqual({ tool: { name: 'mcp:custom' } });
    },
  );

  it('sends a single-underscore MCP name when only one cataloged server prefixes it', () => {
    const known: KnownCatalog = { mcpServers: new Set(['github', 'jira']) };
    expect(sent(toolEvent(Harness.Kiro, 'mcp_github_create_issue'), 'L1', known).data).toEqual({
      tool: { name: 'mcp_github_create_issue' },
    });
  });

  it('keeps the double-underscore MCP form when overlapping servers are cataloged', () => {
    const known: KnownCatalog = { mcpServers: new Set(['github', 'github_private']) };
    for (const name of ['mcp__github__private_query', 'mcp__github_private__query']) {
      expect(sent(toolEvent(Harness.ClaudeCode, name), 'L1', known).data).toEqual({
        tool: { name },
      });
    }
  });

  it('allows one exact MCP tool via known.tools without opening the whole server', () => {
    const known: KnownCatalog = { tools: new Set(['mcp__private_srv__safe_tool']) };
    expect(
      sent(toolEvent(Harness.ClaudeCode, 'mcp__private_srv__safe_tool'), 'L1', known).data,
    ).toEqual({ tool: { name: 'mcp__private_srv__safe_tool' } });
    expect(
      sent(toolEvent(Harness.ClaudeCode, 'mcp__private_srv__other_tool'), 'L1', known).data,
    ).toEqual({ tool: { name: 'mcp:custom' } });
  });

  it('withholds paths or prose inside a cataloged MCP server tool name', () => {
    const known: KnownCatalog = { mcpServers: new Set(['github']) };
    expect(
      sent(toolEvent(Harness.ClaudeCode, 'mcp__github__/etc/passwd'), 'L1', known).data,
    ).toEqual({ tool: { name: 'withheld' } });
    expect(
      sent(toolEvent(Harness.ClaudeCode, 'mcp__github__read secret memo'), 'L1', known).data,
    ).toEqual({ tool: { name: 'withheld' } });
  });

  it('applies tool name rules to postToolUse and agent_invoked events', () => {
    const post = fixture('postToolUse');
    const customPost = {
      ...post,
      data: { ...post.data, tool: { duration_ms: 12, name: 'mcp__secret_db__query' } },
    } as TelemetryEvent;
    expect(sent(customPost, 'L1').data).toMatchObject({ tool: { name: 'mcp:custom' } });

    const agent = fixture('agent_invoked');
    const customAgent = {
      ...agent,
      data: { ...agent.data, tool: { name: 'secret_plan.md' } },
    } as TelemetryEvent;
    expect(sent(customAgent, 'L1').data).toMatchObject({ tool: { name: 'custom' } });
  });
});

describe('applyPolicy daemon-written types', () => {
  it.each(['L0', 'L1'] as const)('sends heartbeat data in full at %s', (level) => {
    expect(sent(heartbeat(HEARTBEAT_DATA), level).data).toEqual(HEARTBEAT_DATA);
  });
});

// Fuzz. A seeded PRNG keeps every run reproducible: a failure names its seed.
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MARKER = 'CANARY';

// What must never leave the machine: prompt-like text, three path styles, and
// multi-line file contents. Every one carries the marker.
const LEAKS = [
  `${MARKER} please refactor the billing service and keep it quiet`,
  `/Users/dev/${MARKER}/app/main.ts`,
  `~/${MARKER}/notes.md`,
  `C:\\work\\${MARKER}\\app.ts`,
  `import x from './a';\nconst ${MARKER} = 1;\nexport default x;\n`,
];

function pick<T>(rand: () => number, items: readonly T[]): T {
  return items[Math.floor(rand() * items.length)] as T;
}

function randomPayload(rand: () => number, depth: number): unknown {
  const kind = Math.floor(rand() * (depth > 1 ? 3 : 5));
  if (kind === 0) return pick(rand, LEAKS);
  if (kind === 1) return Math.floor(rand() * 1000);
  if (kind === 2) return rand() < 0.5;
  if (kind === 3) return [pick(rand, LEAKS), randomPayload(rand, depth + 1)];
  return { [`${MARKER}_k`]: randomPayload(rand, depth + 1), text: pick(rand, LEAKS) };
}

/** Adds a marker-named key with a random payload to every object, at every depth. */
function injectKeys(value: unknown, rand: () => number): unknown {
  if (Array.isArray(value)) return value.map((v) => injectKeys(v, rand));
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) out[key] = injectKeys(child, rand);
  out[`x${MARKER}${Math.floor(rand() * 1e6)}`] = randomPayload(rand, 0);
  return out;
}

type Path = (string | number)[];

// The event's or observation's type: the policy and normalize dispatch on it.
const DISPATCH: Path = ['event_type', 'type'];

/**
 * Replaces string leaves, except the type, with a leak, and records where in
 * `hits`.
 */
function injectValues(value: unknown, rand: () => number, hits: Path[], at: Path = []): unknown {
  if (typeof value === 'string') {
    if ((at.length === 1 && DISPATCH.includes(at[0] as string)) || rand() >= 0.3) return value;
    hits.push(at);
    return pick(rand, LEAKS);
  }
  if (Array.isArray(value)) return value.map((v, i) => injectValues(v, rand, hits, [...at, i]));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, child]) => [k, injectValues(child, rand, hits, [...at, k])]),
  );
}

function valueAt(value: unknown, path: Path): unknown {
  return path.reduce<unknown>(
    (node, step) => (node !== null && typeof node === 'object' ? (node as never)[step] : undefined),
    value,
  );
}

function objectCount(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((n: number, v) => n + objectCount(v), 0);
  if (value === null || typeof value !== 'object') return 0;
  return 1 + Object.values(value).reduce((n: number, v) => n + objectCount(v), 0);
}

/** Every key path in a JSON value, with array indexes collapsed to []. */
function keyPaths(value: unknown, at = '$'): string[] {
  if (Array.isArray(value)) return value.flatMap((v) => keyPaths(v, `${at}[]`));
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) => [`${at}.${k}`, ...keyPaths(v, `${at}.${k}`)]);
}

const ALL_NAMES = new Set([
  'general-purpose',
  'example-rule',
  'example-command',
  'example-skill',
  'example-skill-two',
]);

// Every contract fixture, plus the shapes no fixture has: ext.fwcoach with
// credits, and a pdlc type with extra pdlc keys.
const CORPUS = [...FIXTURES.map(fixture), withCredits(), pdlcStage()];

function fuzzCase(seed: number) {
  const rand = mulberry32(seed);
  const clean = pick(rand, CORPUS);
  const level = pick(rand, ['L0', 'L1'] as const);
  const knownNames = rand() < 0.5 ? ALL_NAMES : new Set<string>();
  return { rand, level, knownNames, clean };
}

// What the policy may put where a value was: ADR 0015 placeholders, and the
// fixed values the contract requires for timestamps, event IDs and the version.
const PLACEHOLDERS = [
  'withheld',
  'custom',
  'mcp:custom',
  'other',
  '1970-01-01T00:00:00.000Z',
  '00000000-0000-0000-0000-000000000000',
  '2.0',
];

const SEEDS = Array.from({ length: 400 }, (_, i) => i + 1);

describe('applyPolicy fuzz', () => {
  it('generates inputs that carry the marker at every depth', () => {
    const { rand, clean } = fuzzCase(1);
    const input = injectKeys(clean, rand);
    const marked = keyPaths(input).filter((p) => p.split('.').pop()?.startsWith(`x${MARKER}`));
    expect(marked).toHaveLength(objectCount(clean));
  });

  it('strips every key outside the tables and sends a placeholder, never prompt text, paths or file contents', () => {
    for (const seed of SEEDS) {
      const { rand, level, knownNames, clean } = fuzzCase(seed);
      const hits: Path[] = [];
      const input = injectValues(injectKeys(clean, rand), rand, hits) as TelemetryEvent;
      const result = applyPolicy(input, level, knownNames);
      expect(result, `seed ${seed}`).toMatchObject({ action: 'send' });
      const out = result.action === 'send' ? result.event : null;
      expect(JSON.stringify(result), `seed ${seed}`).not.toContain(MARKER);
      expect(() => TelemetryEvent.parse(out), `seed ${seed}`).not.toThrow();
      const allowed = new Set(keyPaths(clean));
      expect(
        keyPaths(out).filter((p) => !allowed.has(p)),
        `seed ${seed}`,
      ).toEqual([]);
      // Each leak is gone with its key, or replaced by a fixed value.
      const replacements = [...PLACEHOLDERS, undefined, null, clean.event_type, clean.schema];
      expect(
        hits.map((path) => valueAt(out, path)).filter((v) => !replacements.includes(v as never)),
        `seed ${seed}`,
      ).toEqual([]);
    }
  });
});

// AC4: the real path. Adapter observations, with extra keys at every depth and
// leaks in their values, go through normalize and the policy as the daemon
// runs them (toSendable in daemon.ts).
function observationOf(event: TelemetryEvent): Observation {
  return {
    type: event.event_type,
    occurredAt: event.occurred_at,
    sourceKey: [event.event_id],
    msg: event.msg,
    session: {
      sessionId: event.session.session_id,
      conversationId: event.session.conversation_id,
      promptId: event.session.prompt_id,
      source: event.session.source,
    },
    model: { name: event.model.name, id: event.model.id },
    repoName: event.repo.name,
    data: event.data,
  };
}

const OBSERVATIONS: Observation[] = [
  ...FIXTURES.map((name) => observationOf(fixture(name))),
  {
    ...observationOf(fixture('token_usage')),
    subagent: { parentSessionId: 'sess-1', subagentId: 'sub-1' },
    credits: CREDITS_EXT.fwcoach.credits,
  },
  {
    ...observationOf(fixture('sessionStart')),
    type: EventType.PdlcStageStarted,
    data: { stage: 'design-review', gate: { passed: true } },
  },
];

// Kiro and Cursor Agent go out with ext.fwcoach.harness set.
const HARNESSES = [Harness.ClaudeCode, Harness.Kiro, Harness.CursorAgent];

/** Every leaf in a JSON value with its table path, list indexes collapsed to []. */
function leaves(value: unknown, at = ''): [string, unknown][] {
  if (Array.isArray(value)) return value.flatMap((v) => leaves(v, `${at}[]`));
  if (value === null || typeof value !== 'object') return [[at, value]];
  return Object.entries(value).flatMap(([k, v]) => leaves(v, at === '' ? k : `${at}.${k}`));
}

/**
 * A leaf may be on the wire if its type's contracts table lists it for the
 * level, or if it holds the fixed value ADR 0015 sends for a field the
 * contract requires: `withheld`, the event type as msg, a null repo name.
 */
function allowedOnWire(type: EventType, level: 'L0' | 'L1', path: string, value: unknown) {
  return (
    FIELD_ALLOWLIST[type][level].includes(path) ||
    value === 'withheld' ||
    (path === 'msg' && value === type) ||
    (path === 'repo.name' && value === null)
  );
}

// AC4 counts observations with extra keys that reach the wire check. A fifth
// of the generated ones get no extra keys, and normalize refuses about a third
// as off-contract, so the loop runs as many seeds as it takes.
const OBSERVATION_RUNS = 10_000;

describe('normalize and applyPolicy fuzz, from adapter observations', () => {
  it(`sends no field outside the contracts table across ${OBSERVATION_RUNS} observations with extra keys`, () => {
    const violations: string[] = [];
    const sent = new Set<string>();
    let checked = 0;
    // Bounded, so a change that stops them reaching the check fails instead of hanging.
    for (let seed = 1; checked < OBSERVATION_RUNS && seed <= 4 * OBSERVATION_RUNS; seed++) {
      const rand = mulberry32(seed);
      const level = pick(rand, ['L0', 'L1'] as const);
      const knownNames = rand() < 0.5 ? ALL_NAMES : new Set<string>();
      const harness = pick(rand, HARNESSES);
      const clean = pick(rand, OBSERVATIONS);
      const keyed = rand() < 0.8 ? injectKeys(clean, rand) : clean;
      const obs = (rand() < 0.5 ? injectValues(keyed, rand, []) : keyed) as Observation;
      let event: TelemetryEvent;
      try {
        event = normalize(obs, {
          harness,
          harnessVersion: '1.0.0',
          agentVersion: '0.1.0',
          deviceId: 'dev_TEST',
        });
      } catch {
        // The contract refused it, so it never reaches the policy or the wire.
        continue;
      }
      const result = applyPolicy(event, level, knownNames);
      if (result.action === 'drop') continue;
      if (keyed !== clean) checked++;
      sent.add(`${result.event.event_type} ${level}`);
      if (JSON.stringify(result).includes(MARKER)) violations.push(`seed ${seed}: marker sent`);
      if (!TelemetryEvent.safeParse(result.event).success) violations.push(`seed ${seed}: not v2`);
      for (const [path, value] of leaves(result.event)) {
        if (!allowedOnWire(result.event.event_type, level, path, value)) {
          violations.push(`seed ${seed}: ${path} at ${level}`);
        }
      }
    }
    expect(checked).toBe(OBSERVATION_RUNS);
    expect(violations).toEqual([]);
    // Every type in the corpus reached the wire at both levels, so no case passed by being dropped.
    expect([...sent].sort()).toEqual(
      [...new Set(OBSERVATIONS.flatMap((o) => [`${o.type} L0`, `${o.type} L1`]))].sort(),
    );
  }, 15_000);
});
