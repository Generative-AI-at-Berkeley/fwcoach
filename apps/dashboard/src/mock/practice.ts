import { api } from '@fwcoach/contracts';

import { type DayRange, eachDay } from '@/lib/range';
import { type Curve, curveLevel, weekendFactor } from '@/mock/days';
import { ORG_UNITS, subtree } from '@/mock/org';

/**
 * Mock practice findings as curves over calendar dates, like the skill mock,
 * so any range (and the previous period it is compared with) gets consistent
 * numbers. The rules are invented examples of what metadata alone can show.
 * The real catalog belongs to whoever takes the route (docs/tickets.md, Not
 * yet owned).
 */

interface MockRule {
  ruleId: string;
  name: string;
  description: string;
  guidance: string;
  severity: api.FindingSeverity;
  /** Weekday engineers with a finding. */
  curve: Curve;
  findingsPerEngineerDay: number;
}

// Sorted by name, as the contract asks.
const RULES: readonly MockRule[] = [
  {
    ruleId: 'context-limit',
    name: 'Context limit reached',
    description: 'A session ended because its context window filled up.',
    guidance: 'Split the work into smaller sessions, or hand parts of it to subagents.',
    severity: api.FindingSeverity.Warning,
    curve: [
      ['2026-08-01', 2],
      ['2026-11-01', 4],
    ],
    findingsPerEngineerDay: 2,
  },
  {
    ruleId: 'empty-session',
    name: 'Empty sessions',
    description: 'A session ended within a minute with no tool calls.',
    guidance: 'Nothing to do while this stays at zero.',
    severity: api.FindingSeverity.Info,
    curve: [['2026-08-01', 0]],
    findingsPerEngineerDay: 0,
  },
  {
    ruleId: 'approve-all',
    name: 'Every tool call approved automatically',
    description: 'A session ran with approval prompts turned off for all tools.',
    guidance: 'Keep prompts on and allowlist the safe commands instead.',
    severity: api.FindingSeverity.Critical,
    curve: [
      ['2026-08-01', 3],
      ['2026-11-10', 2],
      ['2026-12-01', 1],
    ],
    findingsPerEngineerDay: 3,
  },
  {
    ruleId: 'tool-failures',
    name: 'Repeated tool failures',
    description: 'The same tool failed five or more times in a row in one session.',
    guidance: 'Check the setup and permissions of that tool before retrying.',
    severity: api.FindingSeverity.Critical,
    curve: [
      ['2026-08-01', 0],
      ['2026-11-20', 1],
    ],
    findingsPerEngineerDay: 1,
  },
  {
    ruleId: 'unlinked-subagent',
    name: 'Subagent runs with no parent',
    description: 'A subagent session could not be linked to the session that started it.',
    guidance: 'Update the tool. Older versions do not record the link.',
    severity: api.FindingSeverity.Info,
    curve: [
      ['2026-08-01', 2],
      ['2026-11-26', 1],
    ],
    findingsPerEngineerDay: 1,
  },
  {
    ruleId: 'long-session',
    name: 'Very long sessions',
    description: 'A session ran past 200 requests without a fresh start.',
    guidance: 'Start a new session for each task so the context stays relevant.',
    severity: api.FindingSeverity.Warning,
    curve: [
      ['2026-08-01', 1],
      ['2026-10-15', 3],
    ],
    findingsPerEngineerDay: 1,
  },
];

const DEPARTMENTS = ['org-mobile', 'org-payments', 'org-platform'] as const;

function dailyEngineers(rule: MockRule, day: string): number {
  return Math.round(curveLevel(rule.curve, day) * weekendFactor(day));
}

export function practiceHealth(range: DayRange): api.PracticeHealth {
  const days = eachDay(range);
  const scope = subtree('e-100').length;
  const active = scope - 1;

  // Distinct engineers over a period exceed the busiest day. One extra per four weeks.
  const overPeriod = (peak: number) =>
    peak === 0 ? 0 : Math.min(active, peak + Math.floor(days.length / 28));

  const rules = RULES.map((rule) => {
    const daily = days.map((day) => dailyEngineers(rule, day));
    const engineers = overPeriod(Math.max(0, ...daily));
    return {
      ruleId: rule.ruleId,
      name: rule.name,
      description: rule.description,
      guidance: rule.guidance,
      severity: rule.severity,
      engineers,
      findings: daily.reduce((sum, value) => sum + value * rule.findingsPerEngineerDay, 0),
      trend: days.map((day, index) => ({ day, engineers: daily[index] ?? 0 })),
      departments: DEPARTMENTS.map((orgUnitId, index) => ({
        orgUnitId,
        name: ORG_UNITS[orgUnitId],
        engineers: Math.floor(engineers / 3) + (index === 2 ? engineers % 3 : 0),
      })),
    };
  });

  // Several rules share engineers, so distinct engineers sit well under the sum.
  const distinct = (day: string, only: readonly MockRule[]) =>
    Math.min(
      active,
      Math.round(0.4 * only.reduce((sum, rule) => sum + dailyEngineers(rule, day), 0)),
    );
  // Never fewer than the widest single rule, which is a subset of them.
  const overRules = (severity?: api.FindingSeverity) => {
    const matches = (rule: { severity: api.FindingSeverity }) =>
      severity === undefined || rule.severity === severity;
    const widest = Math.max(0, ...rules.filter(matches).map((rule) => rule.engineers));
    const only = RULES.filter(matches);
    return Math.max(widest, overPeriod(Math.max(0, ...days.map((day) => distinct(day, only)))));
  };

  return {
    range,
    dataThrough: days.at(-1) ?? null,
    totals: {
      engineersInScope: scope,
      activeEngineers: active,
      engineersWithFindings: overRules(),
      engineersWithCritical: overRules(api.FindingSeverity.Critical),
      trend: days.map((day) => ({ day, engineersWithFindings: distinct(day, RULES) })),
    },
    rules,
  };
}
