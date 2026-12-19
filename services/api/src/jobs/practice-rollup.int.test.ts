import { api, EventType, Harness, ToolFailureType } from '@fwcoach/contracts';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { Role } from '../auth/principal.js';
import { AuthMode } from '../config.js';
import {
  createReportDb,
  insertEvents,
  type ReportDb,
  type SeedEvent,
} from '../routes/report-db.js';
import { FAILURE_STREAK, LONG_SESSION_TOOL_CALLS, PracticeRuleId } from './practice-rollup.js';
import { rollupDay } from './rollup-daily.js';

const adminUrl = process.env['DATABASE_URL'];
const appUrl = process.env['APP_DATABASE_URL'];

function daysAgo(n: number): string {
  return new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
}
const day = daysAgo(2);
const unevaluated = daysAgo(3);
const range = `from=${daysAgo(5)}&to=${daysAgo(0)}`;

const admin = 'pr-admin';
const quick = 'pr-quick';
const long = 'pr-long';
const failing = 'pr-failing';
const orphaned = 'pr-orphaned';
const claude = Harness.ClaudeCode;

/** HH:MM:SS for `seconds` after `hour`:00:00. */
function at(hour: number, seconds: number): string {
  const total = hour * 3600 + seconds;
  return [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

function event(
  engineer: string,
  session: string,
  type: EventType,
  time: string,
  payload: object = {},
): SeedEvent {
  return { day, engineer, harness: claude, type, session, at: time, payload };
}

const tool = (name: string) => ({ data: { tool: { name } } });
/** A call the user or a permission policy denied, so the tool never ran. */
const denied = (name: string) => ({
  data: { tool: { name, failure_type: ToolFailureType.Denied } },
});

/** `count` tool events of one type and tool, a second apart from `start`. */
function tools(
  engineer: string,
  session: string,
  type: EventType,
  name: string,
  hour: number,
  start: number,
  count: number,
): SeedEvent[] {
  return Array.from({ length: count }, (_, i) =>
    event(engineer, session, type, at(hour, start + i), tool(name)),
  );
}

const events: SeedEvent[] = [
  // Empty: ended after 30 seconds with no tool call.
  event(quick, 'q-empty', EventType.SessionStart, at(1, 0)),
  event(quick, 'q-empty', EventType.SessionEnd, at(1, 30)),
  // Short, but it called a tool.
  event(quick, 'q-tool', EventType.SessionStart, at(2, 0)),
  event(quick, 'q-tool', EventType.PostToolUse, at(2, 5), tool('Read')),
  event(quick, 'q-tool', EventType.SessionEnd, at(2, 10)),
  // No tool call, but it ran five minutes.
  event(quick, 'q-slow', EventType.SessionStart, at(3, 0)),
  event(quick, 'q-slow', EventType.SessionEnd, at(3, 300)),
  // No end that day: not known to be empty.
  event(quick, 'q-open', EventType.SessionStart, at(4, 0)),
  // Short, and its only tool call failed. It still called a tool.
  event(quick, 'q-failed', EventType.SessionStart, at(5, 0)),
  event(quick, 'q-failed', EventType.ToolFailed, at(5, 5), tool('Read')),
  event(quick, 'q-failed', EventType.SessionEnd, at(5, 10)),
  // Short, and its only tool call was denied. The tool never ran, so it is empty.
  event(quick, 'q-denied', EventType.SessionStart, at(6, 0)),
  event(quick, 'q-denied', EventType.ToolFailed, at(6, 5), denied('Read')),
  event(quick, 'q-denied', EventType.SessionEnd, at(6, 10)),

  // One session past the limit, one exactly at it.
  event(long, 'l-over', EventType.SessionStart, at(1, 0)),
  ...tools(long, 'l-over', EventType.PostToolUse, 'Read', 1, 1, LONG_SESSION_TOOL_CALLS + 1),
  event(long, 'l-at', EventType.SessionStart, at(5, 0)),
  ...tools(long, 'l-at', EventType.PostToolUse, 'Read', 5, 1, LONG_SESSION_TOOL_CALLS),
  // At the limit plus one denied call, which never ran and is not counted.
  event(long, 'l-denied', EventType.SessionStart, at(7, 0)),
  ...tools(long, 'l-denied', EventType.PostToolUse, 'Read', 7, 1, LONG_SESSION_TOOL_CALLS),
  event(long, 'l-denied', EventType.ToolFailed, at(7, 500), denied('Read')),

  // Two streaks: five Shell failures, and ten Grep failures, which are one
  // streak. Runs a success or another tool breaks up do not count.
  event(failing, 'f-1', EventType.SessionStart, at(1, 0)),
  ...tools(failing, 'f-1', EventType.ToolFailed, 'Shell', 1, 1, FAILURE_STREAK),
  event(failing, 'f-1', EventType.PostToolUse, at(1, 100), tool('Shell')),
  ...tools(failing, 'f-1', EventType.ToolFailed, 'Shell', 1, 101, FAILURE_STREAK - 1),
  event(failing, 'f-1', EventType.PostToolUse, at(1, 200), tool('Shell')),
  ...tools(failing, 'f-1', EventType.ToolFailed, 'Shell', 1, 201, 3),
  ...tools(failing, 'f-1', EventType.ToolFailed, 'Grep', 1, 204, 1),
  ...tools(failing, 'f-1', EventType.ToolFailed, 'Shell', 1, 205, 3),
  event(failing, 'f-2', EventType.SessionStart, at(2, 0)),
  ...tools(failing, 'f-2', EventType.ToolFailed, 'Grep', 2, 1, FAILURE_STREAK * 2),
  // The user cut a Bash call short five times. Interrupts are not failures,
  // and one in the middle of a run breaks it up.
  event(failing, 'f-3', EventType.SessionStart, at(3, 0)),
  ...Array.from({ length: FAILURE_STREAK }, (_, i) =>
    event(failing, 'f-3', EventType.ToolFailed, at(3, 1 + i), {
      data: { tool: { name: 'Bash', is_interrupt: true } },
    }),
  ),
  ...tools(failing, 'f-3', EventType.ToolFailed, 'Bash', 3, 10, FAILURE_STREAK - 1),
  event(failing, 'f-3', EventType.ToolFailed, at(3, 20), {
    data: { tool: { name: 'Bash', is_interrupt: true } },
  }),
  ...tools(failing, 'f-3', EventType.ToolFailed, 'Bash', 3, 21, 1),
  // Five denied Bash calls. A denial is not a failure, and one in the middle
  // of a run breaks it up, as an interrupt does.
  event(failing, 'f-4', EventType.SessionStart, at(4, 0)),
  ...Array.from({ length: FAILURE_STREAK }, (_, i) =>
    event(failing, 'f-4', EventType.ToolFailed, at(4, 1 + i), denied('Bash')),
  ),
  ...tools(failing, 'f-4', EventType.ToolFailed, 'Bash', 4, 10, FAILURE_STREAK - 1),
  event(failing, 'f-4', EventType.ToolFailed, at(4, 20), denied('Bash')),
  ...tools(failing, 'f-4', EventType.ToolFailed, 'Bash', 4, 21, 1),

  // A subagent run whose parent session was not found.
  event(orphaned, 'o-child', EventType.PostToolUse, at(1, 0), {
    ...tool('Read'),
    ext: { fwcoach: { is_subagent: true, subagent_id: 'o-child', orphan: true } },
  }),
  // A linked subagent run is not a finding.
  event(orphaned, 'o-parent', EventType.SessionStart, at(2, 0)),
  event(orphaned, 'o-parent', EventType.PostToolUse, at(2, 1), {
    ...tool('Read'),
    ext: { fwcoach: { is_subagent: true, subagent_id: 'o-linked' } },
  }),
];

describe.runIf(adminUrl && appUrl)('practice rules in the daily rollup', () => {
  let db: ReportDb;
  let app: FastifyInstance;

  beforeAll(async () => {
    db = await createReportDb(adminUrl ?? '', appUrl ?? '');
    await db.owner.query(
      "insert into app.org_unit (id, parent_id, name) values ('ou-pr', null, 'Practice')",
    );
    for (const id of [admin, quick, long, failing, orphaned]) {
      await db.owner.query(
        `insert into app.engineer (employee_id, work_email, display_name, department_id)
         values ($1, $1 || '@example.com', 'Synthetic ' || $1, 'ou-pr')`,
        [id],
      );
    }
    await insertEvents(db.owner, events);
    app = buildApp({ pool: db.app, authMode: AuthMode.Local, logger: false });
    await app.ready();
  }, 120_000);

  afterAll(async () => {
    await app.close();
    await db.drop();
  });

  async function health() {
    const res = await app.inject({
      url: `/v1/practice/health?${range}`,
      headers: { 'x-dev-engineer': admin, 'x-dev-roles': Role.PlatformAdmin },
    });
    expect(res.statusCode).toBe(200);
    return api.PracticeHealth.parse(res.json());
  }

  async function findings() {
    const { rows } = await db.owner.query<{
      engineer_id: string;
      rule_id: string;
      findings: string;
    }>(
      `select engineer_id, rule_id, findings::text from app.antipattern_finding
       where day = $1 order by engineer_id, rule_id`,
      [day],
    );
    return rows.map((row) => [row.engineer_id, row.rule_id, Number(row.findings)]);
  }

  it('lists no rules and no data day before the rules have run, even for a rolled-up day', async () => {
    // Rolled up before the catalog existed: no findings, but nothing checked it either.
    await db.owner.query('insert into app.rollup_day (day) values ($1)', [unevaluated]);
    const body = await health();
    expect(body.dataThrough).toBeNull();
    expect(body.rules).toEqual([]);
    // Nothing checked is unknown, not zero findings.
    expect(body.totals).toMatchObject({
      activeEngineers: null,
      engineersWithFindings: null,
      engineersWithCritical: null,
    });
  });

  it('writes one row per engineer and rule with the count of findings', async () => {
    await rollupDay(db.worker, day);
    expect(await findings()).toEqual([
      [failing, PracticeRuleId.ToolFailures, 2],
      [long, PracticeRuleId.LongSession, 1],
      [orphaned, PracticeRuleId.UnlinkedSubagent, 1],
      [quick, PracticeRuleId.EmptySession, 2],
    ]);
  });

  it('gives the same rows when the day is rolled up again', async () => {
    const first = await findings();
    await rollupDay(db.worker, day);
    expect(await findings()).toEqual(first);
    const { rows } = await db.owner.query(
      'select day::text from app.practice_evaluated_day order by day',
    );
    expect(rows).toEqual([{ day }]);
  });

  it('counts the evaluated day in practice health, and every rule, found or not', async () => {
    const body = await health();
    expect(body.dataThrough).toBe(day);
    expect(body.rules.map((rule) => [rule.ruleId, rule.engineers, rule.findings])).toEqual([
      [PracticeRuleId.EmptySession, 1, 2],
      [PracticeRuleId.ToolFailures, 1, 2],
      [PracticeRuleId.UnlinkedSubagent, 1, 1],
      [PracticeRuleId.LongSession, 1, 1],
    ]);
    expect(body.totals).toMatchObject({
      activeEngineers: 4,
      engineersWithFindings: 4,
      engineersWithCritical: 1,
    });
  });
});
