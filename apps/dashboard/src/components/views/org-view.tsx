'use client';

import { Table } from '@freshworks/dew-components';
import type { api } from '@fwcoach/contracts';
import { useQuery } from '@tanstack/react-query';

import { Histogram, Meter } from '@/components/common/charts';
import { Section } from '@/components/common/section';
import { TableFrame } from '@/components/common/table-frame';
import { QueryView } from '@/components/common/states';
import { Figure, Summary } from '@/components/common/summary';
import { Secondary, Value } from '@/components/common/value';
import { Page } from '@/components/layout/page';
import { harnessLabel, priceClassLabel, priceUnitLabel, quantityUnitLabel } from '@/config/labels';
import { useRange } from '@/hooks/use-range';
import { apiClient } from '@/lib/api-client';
import {
  formatCompact,
  formatCount,
  formatCoverage,
  formatPercent,
  formatUnitPrice,
  formatUsd,
  formatUsdCents,
} from '@/lib/format';
import { queryKeys } from '@/lib/query-keys';

import styles from './views.module.css';

/**
 * Usage in the unit a tool actually reports. Kiro bills in credits and those
 * are never turned into tokens (ADR 0005), so one column holds either.
 */
function UsageCell({ row }: { row: api.HarnessUsage }) {
  if (row.tokens !== null) {
    return (
      <>
        <Value value={row.tokens} format={(tokens) => `${formatCompact(tokens)} tokens`} />
        <Secondary>{`${formatPercent(row.tokenCoverage)} of requests report tokens`}</Secondary>
      </>
    );
  }
  if (row.credits !== null)
    return <Value value={row.credits} format={(credits) => `${formatCount(credits)} credits`} />;
  return <Value value={null} format={formatCompact} />;
}

/**
 * The price book rows behind the estimated cost (`?explain=true`), so a
 * department head can see what was priced and at what rate. Usage with no
 * sourced rate has no line: it is the part the coverage leaves out.
 */
function CostBreakdown({ cost }: { cost: api.Cost }) {
  const lines = cost.explain ?? [];
  if (lines.length === 0) return null;
  return (
    <Section
      title="How the cost is priced"
      info={`Each line is a price book rate and the usage it priced. ${formatCoverage(cost.costCoverage, 'usage')} has a rate. The rest is not priced.`}
    >
      <TableFrame>
        <Table
          skipPagination
          data={lines.map((line) => ({ ...line, id: line.price.id }))}
          columns={[
            {
              id: 'price',
              header: 'Priced as',
              size: 240,
              cell: ({ row }) => (
                <>
                  <strong>{row.original.price.key}</strong>
                  <Secondary>{priceClassLabel(row.original.price)}</Secondary>
                </>
              ),
            },
            {
              id: 'rate',
              header: 'Rate',
              cell: ({ row }) =>
                `${formatUnitPrice(row.original.price.unitPriceUsd)} ${priceUnitLabel(row.original.price.unit)}`,
            },
            {
              id: 'quantity',
              header: 'Usage',
              cell: ({ row }) =>
                `${formatCompact(Number(row.original.quantity))} ${quantityUnitLabel(row.original.price.unit)}`,
            },
            {
              id: 'cost',
              header: 'Cost',
              cell: ({ row }) => formatUsdCents(row.original.costUsd),
            },
          ]}
        />
      </TableFrame>
    </Section>
  );
}

/**
 * Org overview for a department head (spec 7.6). Cursor IDE and Cursor Agent
 * are separate rows. Every cost carries its coverage.
 *
 * TODO(X-3): usage trend. The API has no trend shape for this route yet
 * (`api.OrgOverview` carries totals only); it needs one agreed with BE-3.
 */
export function OrgView({ orgUnitId }: { orgUnitId: string }) {
  const { range } = useRange();
  const query = useQuery({
    queryKey: queryKeys.orgOverview(orgUnitId, range),
    queryFn: () => apiClient.orgOverview(orgUnitId, range),
  });

  return (
    <Page dataThrough={query.data?.dataThrough} title={query.data?.orgUnit.name ?? 'Org overview'}>
      <QueryView query={query}>
        {(data) => (
          <>
            <Summary>
              <Figure
                label="Active engineers"
                value={formatCount(data.activeEngineers)}
                of={`of ${formatCount(data.engineers)}`}
              />
              <Figure
                label="Estimated cost"
                value={<Value value={data.cost.costUsd} format={formatUsd} missing="priced" />}
                note={formatCoverage(data.cost.costCoverage, 'usage priced')}
              />
              <Figure
                label="Sessions per engineer"
                definition="Median sessions per engineer over the period."
                value={<Value value={data.sessionsPerEngineer.p50} format={formatCount} />}
                note="Median"
              />
              <Figure
                label="Subagent share"
                definition="Share of tokens done by subagents, counted inside the parent session."
                value={<Value value={data.subagentShare} format={formatPercent} />}
              />
            </Summary>

            <Section
              title="By tool"
              info="Each tool reports what it can. Gaps show as not measured, never as zero."
            >
              <TableFrame>
                <Table
                  skipPagination
                  data={data.harnesses.map((row) => ({ ...row, id: row.harness }))}
                  columns={[
                    {
                      id: 'tool',
                      header: 'Tool',
                      cell: ({ row }) => <strong>{harnessLabel(row.original.harness)}</strong>,
                    },
                    {
                      id: 'engineers',
                      header: 'Engineers',
                      size: 200,
                      cell: ({ row }) => {
                        const share =
                          data.engineers === 0
                            ? null
                            : row.original.activeEngineers / data.engineers;
                        return (
                          <span className={styles.shareCell}>
                            <span className={styles.shareTop}>
                              <span className={styles.shareValue}>
                                {formatCount(row.original.activeEngineers)}
                              </span>
                              <Secondary>{`of ${formatCount(data.engineers)}`}</Secondary>
                            </span>
                            <Meter
                              share={share}
                              label={`${formatCount(row.original.activeEngineers)} of ${formatCount(data.engineers)} engineers`}
                            />
                          </span>
                        );
                      },
                    },
                    {
                      id: 'sessions',
                      header: 'Sessions',
                      cell: ({ row }) => formatCount(row.original.sessions),
                    },
                    {
                      id: 'usage',
                      header: 'Usage',
                      size: 240,
                      cell: ({ row }) => <UsageCell row={row.original} />,
                    },
                    {
                      id: 'cost',
                      header: 'Estimated cost',
                      cell: ({ row }) => (
                        <Value
                          value={row.original.cost.costUsd}
                          format={formatUsd}
                          missing="priced"
                        />
                      ),
                    },
                  ]}
                />
              </TableFrame>
            </Section>

            <CostBreakdown cost={data.cost} />

            <Section
              title="Sessions per engineer"
              info="Engineers in each band. A spread, not a ranking, so nobody is named."
            >
              <Histogram
                label="Engineers by number of sessions"
                bins={data.sessionsPerEngineer.buckets.map((bucket) => {
                  // The API sends one-value bands for a small org: "3", not "3 to 3".
                  const band =
                    bucket.from === bucket.to
                      ? formatCount(bucket.from)
                      : `${formatCount(bucket.from)} to ${formatCount(bucket.to)}`;
                  return {
                    label: band,
                    count: bucket.engineers,
                    title: `${formatCount(bucket.engineers)} engineers had ${band} sessions`,
                  };
                })}
              />
            </Section>
          </>
        )}
      </QueryView>
    </Page>
  );
}
