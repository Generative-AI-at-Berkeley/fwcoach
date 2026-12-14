'use client';

import { SegmentedTabs, Table } from '@freshworks/dew-components';
import type { api } from '@fwcoach/contracts';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import { Meter } from '@/components/common/charts';
import { PersonName, RowChevron } from '@/components/common/person';
import { usePaged } from '@/components/common/pager';
import { Section } from '@/components/common/section';
import { TableFrame } from '@/components/common/table-frame';
import { EmptyState, QueryView } from '@/components/common/states';
import { Figure, Summary } from '@/components/common/summary';
import { Secondary, Value } from '@/components/common/value';
import { Page } from '@/components/layout/page';
import { ROUTES } from '@/config/constants';
import { harnessLabel } from '@/config/labels';
import { useRange, useWithRange } from '@/hooks/use-range';
import { apiClient } from '@/lib/api-client';
import { formatCount, formatCoverage, formatPercent, formatUsd } from '@/lib/format';
import { queryKeys } from '@/lib/query-keys';

import segments from './skills-view.module.css';
import styles from './views.module.css';

/** How many levels of teams the breakdown can show. The API accepts any depth of 1 or more. */
const DEPTHS = [1, 2, 3] as const;
type Depth = (typeof DEPTHS)[number];

const byName = (a: string, b: string) => a.localeCompare(b);

/** Teams below this leader, by manager name. A row opens that team. */
function TeamsTable({
  rollup,
  depth,
  onDepthChange,
}: {
  rollup: api.LeaderRollup;
  depth: Depth;
  onDepthChange: (depth: Depth) => void;
}) {
  const router = useRouter();
  // Drilling down keeps the chosen period.
  const withRange = useWithRange();
  const teams = [...rollup.teams].sort((a, b) => byName(a.managerName, b.managerName));
  const { visible, nav } = usePaged(teams, 8);
  return (
    <Section
      title={`Teams under ${rollup.manager.name}`}
      info="Each row is everyone under that manager. One level shows the teams that report here, more levels add the teams below them. Sorted by name."
      footer={nav}
      actions={
        <SegmentedTabs
          className={segments.segments}
          size="mini"
          value={String(depth)}
          onValueChange={(value) => {
            onDepthChange(DEPTHS.find((option) => String(option) === value) ?? 1);
          }}
        >
          <SegmentedTabs.List aria-label="Team levels">
            {DEPTHS.map((option) => (
              <SegmentedTabs.Trigger key={option} value={String(option)}>
                {option === 1 ? '1 level' : `${String(option)} levels`}
              </SegmentedTabs.Trigger>
            ))}
          </SegmentedTabs.List>
        </SegmentedTabs>
      }
    >
      {teams.length === 0 ? (
        <EmptyState
          title="No teams below this level"
          description="Nobody who reports here leads a team on these dates."
        />
      ) : (
        <TableFrame clickable>
          <Table
            skipPagination
            data={visible.map((team) => ({ ...team, id: team.managerId }))}
            onRowClick={(row) => {
              router.push(withRange(ROUTES.leader(row.managerId)));
            }}
            columns={[
              {
                id: 'manager',
                header: 'Manager',
                size: 240,
                cell: ({ row }) => <PersonName name={row.original.managerName} />,
              },
              {
                id: 'active',
                header: 'Team using AI tools',
                size: 220,
                cell: ({ row }) => {
                  const team = row.original;
                  const share = team.engineers === 0 ? null : team.activeEngineers / team.engineers;
                  return (
                    <span className={styles.shareCell}>
                      <span className={styles.shareTop}>
                        <span className={styles.shareValue}>
                          <Value value={share} format={formatPercent} />
                        </span>
                        <Secondary>
                          {`${formatCount(team.activeEngineers)} of ${formatCount(team.engineers)}`}
                        </Secondary>
                      </span>
                      <Meter
                        share={share}
                        label={`${formatCount(team.activeEngineers)} of ${formatCount(team.engineers)} engineers`}
                      />
                    </span>
                  );
                },
              },
              {
                id: 'sessions',
                header: 'Team sessions',
                size: 130,
                cell: ({ row }) => formatCount(row.original.sessions),
              },
              {
                id: 'cost',
                header: 'Estimated cost',
                size: 220,
                cell: ({ row }) => (
                  <span className={styles.shareTop}>
                    <Value value={row.original.cost.costUsd} format={formatUsd} missing="priced" />
                    <Secondary>
                      {formatCoverage(row.original.cost.costCoverage, 'usage priced')}
                    </Secondary>
                  </span>
                ),
              },
              { id: 'go', header: '', size: 48, cell: () => <RowChevron /> },
            ]}
          />
        </TableFrame>
      )}
    </Section>
  );
}

/** The people who report here, by name, with enablement signals only. A row opens the person. */
function ReportsTable({ rollup }: { rollup: api.LeaderRollup }) {
  const router = useRouter();
  const withRange = useWithRange();
  const reports = [...rollup.directReports].sort((a, b) => byName(a.name, b.name));
  const { visible, nav } = usePaged(reports, 8);
  return (
    <Section title={`Reporting to ${rollup.manager.name}`} footer={nav}>
      <TableFrame clickable>
        <Table
          skipPagination
          data={visible.map((report) => ({ ...report, id: report.engineerId }))}
          onRowClick={(row) => {
            router.push(withRange(ROUTES.engineer(row.engineerId)));
          }}
          columns={[
            {
              id: 'name',
              header: 'Name',
              size: 240,
              cell: ({ row }) => <PersonName name={row.original.name} />,
            },
            {
              id: 'tools',
              header: 'Their tools',
              cell: ({ row }) => row.original.harnesses.map(harnessLabel).join(', ') || 'None yet',
            },
            {
              id: 'unused',
              header: 'Skills never used',
              cell: ({ row }) =>
                `${formatCount(row.original.skillsNeverUsed)} of ${formatCount(row.original.skillsInstalled)}`,
            },
            { id: 'go', header: '', size: 48, cell: () => <RowChevron /> },
          ]}
        />
      </TableFrame>
    </Section>
  );
}

/**
 * Leader drill-down: org to team to individual (spec 7.6). Teams open the
 * next leader down, people open their own page. Both are sorted by name,
 * never by usage (spec 8).
 */
export function LeaderView({ managerId }: { managerId: string }) {
  const { range } = useRange();
  const [depth, setDepth] = useState<Depth>(1);
  const query = useQuery({
    queryKey: queryKeys.leaderRollup(managerId, depth, range),
    queryFn: () => apiClient.leaderRollup(managerId, depth, range),
    // Changing the level keeps the page in place while the next answer loads.
    placeholderData: (previous) => (previous?.manager.id === managerId ? previous : undefined),
  });
  const data = query.data;

  return (
    <Page
      dataThrough={query.data?.dataThrough}
      title={data?.manager.name ?? 'Teams'}
      crumbs={data?.chain.map((person) => ({ label: person.name, href: ROUTES.leader(person.id) }))}
    >
      <QueryView query={query}>
        {(rollup) => (
          <>
            <Summary>
              <Figure
                label="Active engineers"
                value={formatCount(rollup.total.activeEngineers)}
                of={`of ${formatCount(rollup.total.engineers)}`}
              />
              <Figure label="Sessions" value={formatCount(rollup.total.sessions)} />
              <Figure
                label="Estimated cost"
                value={
                  <Value value={rollup.total.cost.costUsd} format={formatUsd} missing="priced" />
                }
                note={formatCoverage(rollup.total.cost.costCoverage, 'usage priced')}
              />
              <Figure
                label="Subagent share"
                definition="Share of tokens done by subagents, counted inside the parent session."
                value={<Value value={rollup.total.subagentShare} format={formatPercent} />}
              />
            </Summary>

            <TeamsTable rollup={rollup} depth={depth} onDepthChange={setDepth} />
            {/* The API can leave people out while teams are still served. Then only teams show. */}
            {rollup.directReports.length > 0 && <ReportsTable rollup={rollup} />}
          </>
        )}
      </QueryView>
    </Page>
  );
}
