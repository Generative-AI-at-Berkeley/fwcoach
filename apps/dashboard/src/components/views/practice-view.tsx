'use client';

import { Table } from '@freshworks/dew-components';
import { api } from '@fwcoach/contracts';

import { Meter, Sparkline, TrendChart } from '@/components/common/charts';
import { usePaged } from '@/components/common/pager';
import { Section } from '@/components/common/section';
import { SeverityLabel } from '@/components/common/status';
import { TableFrame } from '@/components/common/table-frame';
import { EmptyState, QueryView } from '@/components/common/states';
import { Delta, Figure, Summary } from '@/components/common/summary';
import { Value } from '@/components/common/value';
import { Page } from '@/components/layout/page';
import { usePracticeHealth } from '@/hooks/use-practice-health';
import { ApiError } from '@/lib/api-client';
import { rulesToCoach } from '@/lib/finding-severity';
import { formatCount, formatPercent, formatPointsDelta } from '@/lib/format';
import { rollingMean } from '@/lib/range';

// The same card grid, list and cell styles as skill adoption, so the two pages line up.
import styles from './skills-view.module.css';

const WIDGET_HEIGHT = 400;

const share = (part: number | null, whole: number | null) =>
  part === null || whole === null || whole === 0 ? null : part / whole;

const engineersLabel = (count: number) =>
  `${formatCount(count)} ${count === 1 ? 'engineer' : 'engineers'}`;

function Kpis({
  data,
  previous,
  days,
}: {
  data: api.PracticeHealth;
  previous: api.PracticeHealth | undefined;
  days: number;
}) {
  const t = data.totals;
  const rate = share(t.engineersWithFindings, t.activeEngineers);
  const before = previous
    ? share(previous.totals.engineersWithFindings, previous.totals.activeEngineers)
    : null;
  const delta = formatPointsDelta(rate, before);
  const withFindings = data.rules.filter((rule) => rule.engineers > 0).length;
  const findings = data.rules.reduce((sum, rule) => sum + rule.findings, 0);
  return (
    <Summary>
      <Figure
        label="Engineers with findings"
        definition="Had at least one finding in the period, out of engineers who ran a session."
        value={<Value value={rate} format={formatPercent} />}
        delta={
          delta && delta !== 'No change' ? (
            <Delta
              text={delta}
              tone={delta.startsWith('+') ? 'up' : 'down'}
              against={`vs previous ${String(days)} days`}
            />
          ) : undefined
        }
        note={`${formatCount(t.engineersWithFindings)} of ${formatCount(t.activeEngineers)} active engineers`}
      />
      <Figure
        label="With a critical finding"
        definition="Had at least one finding from a critical rule in the period."
        value={formatCount(t.engineersWithCritical)}
        of={`of ${formatCount(t.activeEngineers)}`}
      />
      <Figure
        label="Rules with findings"
        definition="Rules that matched at least once in the period, out of rules checked."
        value={formatCount(withFindings)}
        of={`of ${formatCount(data.rules.length)}`}
      />
      <Figure
        label="Findings"
        definition="Every time a rule matched in the period. One engineer can account for several."
        value={formatCount(findings)}
      />
    </Summary>
  );
}

function DailyFindings({
  data,
  previous,
  days,
}: {
  data: api.PracticeHealth;
  previous: api.PracticeHealth | undefined;
  days: number;
}) {
  const trendDays = data.totals.trend.map((point) => point.day);
  const series = [
    {
      label: 'This period',
      kind: 'primary' as const,
      values: rollingMean(data.totals.trend.map((p) => p.engineersWithFindings)),
    },
    ...(previous && previous.totals.trend.length === trendDays.length
      ? [
          {
            label: `Previous ${String(days)} days`,
            kind: 'compare' as const,
            values: rollingMean(previous.totals.trend.map((p) => p.engineersWithFindings)),
          },
        ]
      : []),
  ];
  return (
    <Section
      title="Daily engineers with findings"
      info="Engineers with a finding from any rule each day, as a 7-day average."
      height={WIDGET_HEIGHT}
    >
      {trendDays.length > 1 ? (
        <TrendChart
          days={trendDays}
          series={series}
          height={276}
          unit="engineers a day"
          format={(value) => value.toFixed(1)}
        />
      ) : (
        <EmptyState title="Not enough days" description="Pick a longer period to see a trend." />
      )}
    </Section>
  );
}

/** Rules with findings and what to try, three to a page so the card keeps its height. */
function CoachCard({ rules }: { rules: readonly api.PracticeRule[] }) {
  const { visible, nav } = usePaged(rules, 3);
  return (
    <Section
      title="What to coach"
      info="Rules with findings in the period, most severe first. Each one says what to try instead."
      height={WIDGET_HEIGHT}
      footer={nav}
    >
      {rules.length === 0 ? (
        <p className={styles.none}>No rule matched in this period.</p>
      ) : (
        <ul className={styles.insightList}>
          {visible.map((rule) => (
            <li key={rule.ruleId} className={styles.insight}>
              <div className={styles.insightHead}>
                <strong>{rule.name}</strong>
                <SeverityLabel severity={rule.severity} />
              </div>
              <p
                className={styles.reason}
              >{`${engineersLabel(rule.engineers)}. ${rule.guidance}`}</p>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function RulesTable({
  rules,
  activeEngineers,
  days,
}: {
  rules: readonly api.PracticeRule[];
  activeEngineers: number | null;
  days: number;
}) {
  const { visible, nav } = usePaged(rules, 6);
  return (
    <Section
      title="All rules"
      info="Engineers is how many had at least one finding, out of engineers who ran a session. Rules are checked on session metadata only, never on prompts or files."
      footer={nav}
    >
      <TableFrame>
        <Table
          skipPagination
          data={visible.map((rule) => ({ ...rule, id: rule.ruleId }))}
          columns={[
            {
              id: 'rule',
              header: 'Rule',
              size: 280,
              cell: ({ row }) => (
                <strong title={row.original.description}>{row.original.name}</strong>
              ),
            },
            {
              id: 'severity',
              header: 'Severity',
              size: 110,
              cell: ({ row }) => <SeverityLabel severity={row.original.severity} />,
            },
            {
              id: 'engineers',
              header: 'Engineers',
              size: 200,
              cell: ({ row }) => {
                const { engineers } = row.original;
                const rate = share(engineers, activeEngineers);
                return (
                  <span className={styles.inline}>
                    <span className={styles.meter}>
                      <Meter
                        share={rate}
                        label={`${formatCount(engineers)} of ${formatCount(activeEngineers)} active engineers`}
                        tone={engineers === 0 ? 'muted' : 'data'}
                      />
                    </span>
                    <span className={styles.rate}>
                      <Value value={rate} format={formatPercent} />
                    </span>
                    <span className={styles.secondary}>
                      {`${formatCount(engineers)} of ${formatCount(activeEngineers)}`}
                    </span>
                  </span>
                );
              },
            },
            {
              id: 'trend',
              header: 'Trend',
              size: 130,
              cell: ({ row }) => {
                const points = row.original.trend;
                const peak = Math.max(0, ...points.map((p) => p.engineers));
                return (
                  <Sparkline
                    values={rollingMean(points.map((point) => point.engineers))}
                    label={`Daily engineers over ${String(days)} days as a 7-day average. Busiest day had ${formatCount(peak)}.`}
                  />
                );
              },
            },
            {
              id: 'findings',
              header: 'Findings',
              size: 100,
              cell: ({ row }) => formatCount(row.original.findings),
            },
            {
              id: 'departments',
              header: 'Departments',
              size: 260,
              cell: ({ row }) => {
                const where = row.original.departments.filter((d) => d.engineers > 0);
                if (where.length === 0) return <span className={styles.secondary}>None</span>;
                // Wraps rather than truncating: every department is part of the answer.
                return (
                  <span className={styles.wrapped}>
                    {where.map((d) => `${d.name} ${formatCount(d.engineers)}`).join(', ')}
                  </span>
                );
              },
            },
          ]}
        />
      </TableFrame>
    </Section>
  );
}

/** An API without the practice route at all. */
function notServed(error: Error | null): boolean {
  return error instanceof ApiError && (error.status === 404 || error.status === 501);
}

/**
 * The route is there but has no rules to evaluate, so every count would be a
 * zero that means "not checked" (docs/tickets.md, Practice findings).
 */
function noRuleCatalog(error: Error | null): boolean {
  return error instanceof ApiError && error.problemType === api.ProblemType.RuleCatalogMissing;
}

/**
 * Practice health (spec 7.6): which habits are worth coaching. It counts
 * engineers per rule and never names them, so nothing here ranks people
 * (spec 8).
 */
export function PracticeView() {
  const { current, previous, days } = usePracticeHealth();
  if (notServed(current.error)) {
    return (
      <Page title="Practice health">
        <EmptyState
          title="Practice findings are not available yet"
          description="The API does not serve /v1/practice/health yet. This page fills in once that route lands. Run without API_BASE_URL to see it on sample data."
        />
      </Page>
    );
  }
  if (noRuleCatalog(current.error)) {
    return (
      <Page title="Practice health">
        <EmptyState
          title="No practice rules yet"
          description="No practice rules are installed in app.practice_rule, so no habit has been checked and there are no findings to show. Run the database migrations to install the rule catalog. Findings show up after the next rollup."
        />
      </Page>
    );
  }
  return (
    <Page title="Practice health" dataThrough={current.data?.dataThrough}>
      <QueryView query={current}>
        {(data) => {
          if (data.rules.length === 0) {
            return (
              <EmptyState
                title="No rules checked yet"
                description="No practice rule has run for this scope in this period. Findings show up here after the next rollup."
              />
            );
          }
          return (
            <>
              <Kpis data={data} previous={previous} days={days} />
              <div className={styles.grid}>
                <DailyFindings data={data} previous={previous} days={days} />
                <CoachCard rules={rulesToCoach(data.rules)} />
              </div>
              <RulesTable
                rules={data.rules}
                activeEngineers={data.totals.activeEngineers}
                days={days}
              />
            </>
          );
        }}
      </QueryView>
    </Page>
  );
}
