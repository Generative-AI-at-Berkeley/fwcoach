import { api } from '@fwcoach/contracts';

import { formatCoverage, formatUsd, NOT_MEASURED, NOT_PRICED } from '@/lib/format';

import styles from './value.module.css';

const MISSING = {
  measured: {
    text: NOT_MEASURED,
    why: 'This tool does not record it, so it is left out rather than shown as zero.',
  },
  priced: {
    text: NOT_PRICED,
    why: 'No sourced price exists for this usage yet, so no cost is shown.',
  },
  unused: { text: 'Not used yet', why: 'Nobody who installed it has used it in this range.' },
} as const;

/** The hover explanation for a cost the API says it could not price, by the API's reason. */
const UNPRICED_WHY: Record<api.UnpricedReason, string> = {
  [api.UnpricedReason.NoPriceForModel]:
    'No sourced price exists for this model yet, so no cost is shown. A platform admin can add one to the price book.',
  [api.UnpricedReason.NoCreditRate]:
    'No sourced rate exists for these credits yet, so they stay credits and no cost is shown.',
  [api.UnpricedReason.NoGpuConfig]:
    'No GPU-hour rate is set for this self-hosted deployment, so no cost is shown.',
  [api.UnpricedReason.UsageNotMeasured]:
    'This tool does not record the token counts a price needs, so no cost is shown.',
};

interface ValueProps {
  value: number | null;
  format: (value: number) => string;
  /** What kind of gap a null is. Changes the wording and the hover explanation. */
  missing?: keyof typeof MISSING;
  /** A more specific hover explanation for a null, when the API says why. */
  why?: string | undefined;
}

/**
 * A number, or a muted "Not measured" that explains itself on hover. Unknown
 * must look different from real data, and must never look like zero.
 */
export function Value({ value, format, missing = 'measured', why }: ValueProps) {
  if (value === null) {
    return (
      <span className={styles.unknown} title={why ?? MISSING[missing].why} data-missing>
        {MISSING[missing].text}
      </span>
    );
  }
  return <span className={styles.num}>{format(value)}</span>;
}

/** A second, quieter line under a cell's main value. */
export function Secondary({ children }: { children: string }) {
  return <span className={styles.secondary}>{children}</span>;
}

/** A cost's amount, or "Not priced" that says on hover why, when the API gave a reason. */
export function CostAmount({ cost }: { cost: api.Cost }) {
  return (
    <Value
      value={cost.costUsd}
      format={formatUsd}
      missing="priced"
      why={cost.unpricedReason && UNPRICED_WHY[cost.unpricedReason]}
    />
  );
}

/** A cost and its coverage. AGENTS.md: a cost always shows its coverage. */
export function CostValue({ cost }: { cost: api.Cost }) {
  return (
    <span className={styles.cost}>
      <CostAmount cost={cost} />
      <Secondary>{formatCoverage(cost.costCoverage, 'usage priced')}</Secondary>
    </span>
  );
}
