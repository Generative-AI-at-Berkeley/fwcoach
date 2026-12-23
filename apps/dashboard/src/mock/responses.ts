export { skillAdoption } from '@/mock/skills';
import type { api } from '@fwcoach/contracts';

import type { DayRange } from '@/lib/range';
import { eachDay } from '@/lib/range';
import { lastDay, weekendFactor } from '@/mock/days';
import {
  chainAbove,
  directReports,
  isOrgUnitId,
  managersBelow,
  ORG_UNITS,
  person,
  PEOPLE,
  subtree,
} from '@/mock/org';

/**
 * Mock responses for each query API route, typed against the contract so a
 * contract change breaks the build here first. Numbers are fixed, not random,
 * so screenshots and tests are stable.
 */

/** Token rates as `db/seeds/price_book.json` has them, per 1M tokens. */
const MOCK_RATES = [
  { id: '29', key: 'claude-opus-5', tokenClass: 'input', rate: 5 },
  { id: '30', key: 'claude-opus-5', tokenClass: 'output', rate: 25 },
  { id: '53', key: 'claude-sonnet-5', tokenClass: 'input', rate: 2 },
  { id: '54', key: 'claude-sonnet-5', tokenClass: 'output', rate: 10 },
] as const;

/** `tokens * rate / 1M` as an exact decimal string, the way Postgres prints `numeric`. */
function priced(tokens: number, rate: number): string {
  const micros = tokens * rate;
  return `${String(Math.floor(micros / 1e6))}.${String(micros % 1e6).padStart(6, '0')}`;
}

/** `?explain=true` lines for the given tokens per rate above, and the total they add up to. */
function mockCost(tokens: readonly number[], coverage: number, explain: boolean): api.Cost {
  const lines: api.CostLine[] = MOCK_RATES.flatMap((price, i) => {
    const quantity = tokens[i] ?? 0;
    if (quantity === 0) return [];
    return [
      {
        price: {
          id: price.id,
          kind: 'token',
          key: price.key,
          tokenClass: price.tokenClass,
          unit: 'per_1m_tokens',
          unitPriceUsd: String(price.rate),
          source: 'db/seeds/price_book.json',
          effectiveFrom: '2026-11-01',
          effectiveTo: null,
        },
        quantity: String(quantity),
        costUsd: priced(quantity, price.rate),
      },
    ];
  });
  const costUsd = lines.reduce((sum, line) => sum + Number(line.costUsd), 0);
  return { costUsd, costCoverage: coverage, ...(explain && { explain: lines }) };
}

export function orgOverview(
  orgUnitId: string,
  range: DayRange,
  explain: boolean,
): api.OrgOverview | null {
  if (!isOrgUnitId(orgUnitId)) return null;
  const engineers =
    orgUnitId === 'org-eng'
      ? PEOPLE.length
      : PEOPLE.filter((p) => p.orgUnitId === orgUnitId).length;
  const scale = engineers / PEOPLE.length;
  const n = (value: number) => Math.round(value * scale);
  // Claude Code on Opus, Cursor IDE on Sonnet: input and output tokens per rate in MOCK_RATES.
  const claudeTokens = [n(160_000_000), n(22_000_000), 0, 0];
  const cursorTokens = [0, 0, n(44_000_000), n(7_000_000)];
  return {
    orgUnit: { id: orgUnitId, name: ORG_UNITS[orgUnitId] },
    range,
    dataThrough: lastDay(range),
    engineers,
    activeEngineers: Math.max(1, engineers - 1),
    harnesses: [
      {
        harness: 'claude-code',
        activeEngineers: n(8),
        sessions: n(640),
        tokens: n(182_000_000),
        tokenCoverage: 0.97,
        credits: null,
        cost: mockCost(claudeTokens, 0.97, explain),
      },
      {
        harness: 'cursor',
        activeEngineers: n(5),
        sessions: n(410),
        tokens: n(51_000_000),
        tokenCoverage: 0.62,
        credits: null,
        cost: mockCost(cursorTokens, 0.62, explain),
      },
      {
        harness: 'cursor-agent',
        activeEngineers: n(3),
        sessions: n(95),
        tokens: null,
        tokenCoverage: 0,
        credits: null,
        cost: { costUsd: null, costCoverage: 0, unpricedReason: 'usage_not_measured' },
      },
      // Credits with no sourced rate: shown as credits, never priced (ADR 0005).
      {
        harness: 'kiro',
        activeEngineers: n(4),
        sessions: n(120),
        tokens: null,
        tokenCoverage: 0,
        credits: n(3_400),
        cost: { costUsd: null, costCoverage: 0, unpricedReason: 'no_credit_rate' },
      },
    ],
    cost: mockCost(
      claudeTokens.map((tokens, i) => tokens + (cursorTokens[i] ?? 0)),
      0.71,
      explain,
    ),
    sessionsPerEngineer: {
      p50: 104,
      p90: 188,
      buckets: [
        { from: 0, to: 50, engineers: n(2) },
        { from: 50, to: 100, engineers: n(3) },
        { from: 100, to: 150, engineers: n(3) },
        { from: 150, to: 200, engineers: n(2) },
      ],
    },
    subagentShare: 0.18,
  };
}

/** Daily org totals. Kiro's credits are left unpriced, so coverage stays below 1. */
export function orgTrend(orgUnitId: string, range: DayRange): api.OrgTrend | null {
  if (!isOrgUnitId(orgUnitId)) return null;
  const engineers =
    orgUnitId === 'org-eng'
      ? PEOPLE.length
      : PEOPLE.filter((p) => p.orgUnitId === orgUnitId).length;
  return {
    orgUnit: { id: orgUnitId, name: ORG_UNITS[orgUnitId] },
    range,
    dataThrough: lastDay(range),
    days: eachDay(range).map((day) => {
      const active = Math.max(1, Math.round(engineers * 0.8 * weekendFactor(day)));
      const sessions = active * 5;
      const tokens = sessions * 180_000;
      return {
        day,
        activeEngineers: active,
        sessions,
        tokens,
        credits: Math.round(active * 12),
        cost: { costUsd: Math.round(tokens * 0.0004) / 100, costCoverage: 0.71 },
      };
    }),
  };
}

export function leaderRollup(
  managerId: string,
  depth: number,
  range: DayRange,
): api.LeaderRollup | null {
  const manager = person(managerId);
  if (!manager) return null;
  const team = (lead: { id: string; name: string }) => {
    const members = subtree(lead.id);
    return {
      managerId: lead.id,
      managerName: lead.name,
      engineers: members.length,
      activeEngineers: members.length,
      sessions: members.length * 96,
      cost: { costUsd: members.length * 241, costCoverage: 0.71 },
      subagentShare: 0.18,
    };
  };
  const reports = directReports(managerId);
  const { managerId: _id, managerName: _name, ...total } = team(manager);
  return {
    manager: { id: manager.id, name: manager.name },
    chain: chainAbove(manager.id),
    depth,
    range,
    dataThrough: lastDay(range),
    total,
    teams: managersBelow(manager.id, depth).map(team),
    directReports: reports.map((report, index) => ({
      engineerId: report.id,
      name: report.name,
      harnesses: index % 2 === 0 ? ['claude-code', 'cursor'] : ['kiro'],
      skillsInstalled: 4 + index,
      skillsNeverUsed: index % 3,
    })),
  };
}

export function engineer(engineerId: string, range: DayRange): api.EngineerDetail | null {
  const subject = person(engineerId);
  if (!subject || !isOrgUnitId(subject.orgUnitId)) return null;
  return {
    engineer: {
      id: subject.id,
      name: subject.name,
      orgUnit: { id: subject.orgUnitId, name: ORG_UNITS[subject.orgUnitId] },
    },
    chain: chainAbove(subject.id),
    range,
    harnesses: [
      { harness: 'claude-code', activeDays: 17 },
      { harness: 'cursor', activeDays: 6 },
    ],
    skillsInstalled: [
      { skillId: 'code-review', name: 'code-review', invocations: 38 },
      { skillId: 'release-notes', name: 'release-notes', invocations: 0 },
    ],
    suggestedSkills: [{ skillId: 'test-writer', name: 'test-writer', departmentActiveShare: 0.6 }],
  };
}
