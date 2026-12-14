import { describe, expect, it } from 'vitest';

import { price } from './price.js';
import {
  PriceKind,
  PriceUnit,
  TokenClass,
  UnpricedReason,
  type PriceBook,
  type PriceRow,
} from './price-book.js';
import { billableUsage, priceRollupRow, type RollupUsage } from './reprice.js';

const base = {
  key: 'model-a',
  unit: PriceUnit.Per1mTokens,
  source: 'synthetic price list',
  effectiveFrom: '2026-01-01',
  effectiveTo: null,
};
const rows: PriceRow[] = [
  { ...base, id: '1', kind: PriceKind.Token, tokenClass: TokenClass.Input, unitPriceUsd: '3' },
  { ...base, id: '2', kind: PriceKind.Token, tokenClass: TokenClass.Output, unitPriceUsd: '15' },
];
const creditRate: PriceRow = {
  ...base,
  id: '3',
  kind: PriceKind.Credit,
  key: 'kiro',
  tokenClass: null,
  unitPriceUsd: '0.04',
  unit: PriceUnit.PerCredit,
};
const bookOf = (priceRows: PriceRow[]): PriceBook => ({
  price: (usage, at) => Promise.resolve(price(usage, at, { rows: priceRows, aliases: new Map() })),
});

const rollup = (over: Partial<RollupUsage>): RollupUsage => ({
  harness: 'claude-code',
  modelId: 'model-a',
  requests: '10',
  requestsWithTokens: '10',
  tokens: {},
  credits: null,
  ...over,
});
const DAY = '2026-03-01';

describe('priceRollupRow', () => {
  it('prices per-class tokens and records the price rows used', async () => {
    const cost = await priceRollupRow(
      rollup({ tokens: { input: '1000000', output: '100000' } }),
      DAY,
      bookOf(rows),
    );
    expect(cost).toEqual({ costUsd: '4.5', coverage: 1, priceIds: ['1', '2'], reason: null });
  });

  it('lowers coverage by the requests that reported no tokens', async () => {
    const cost = await priceRollupRow(
      rollup({ requests: '10', requestsWithTokens: '4', tokens: { input: '1000000' } }),
      DAY,
      bookOf(rows),
    );
    expect(cost).toMatchObject({ costUsd: '3', coverage: 0.4, reason: null });
  });

  it('combines a missing class with unmeasured requests', async () => {
    const cost = await priceRollupRow(
      rollup({
        requests: '2',
        requestsWithTokens: '1',
        tokens: { input: '500', cache_read: '500' },
      }),
      DAY,
      bookOf(rows),
    );
    expect(cost).toMatchObject({
      coverage: 0.25,
      priceIds: ['1'],
      reason: UnpricedReason.NoPriceForModel,
    });
  });

  it('gives an unknown model a null cost and a reason', async () => {
    const cost = await priceRollupRow(
      rollup({ modelId: 'model-unknown', tokens: { input: '10' } }),
      DAY,
      bookOf(rows),
    );
    expect(cost).toEqual({
      costUsd: null,
      coverage: 0,
      priceIds: [],
      reason: UnpricedReason.NoPriceForModel,
    });
  });

  it.each([
    ['no token counts at all', rollup({ requestsWithTokens: '0' })],
    ['token counts but no model', rollup({ modelId: null, tokens: { input: '10' } })],
  ])('cannot price a row with %s', async (_case, row) => {
    await expect(priceRollupRow(row, DAY, bookOf(rows))).resolves.toEqual({
      costUsd: null,
      coverage: 0,
      priceIds: [],
      reason: UnpricedReason.UsageNotMeasured,
    });
  });

  it('keeps credits as credits with a null cost until the harness has a rate', async () => {
    const kiro = rollup({
      harness: 'kiro',
      modelId: null,
      requestsWithTokens: '0',
      credits: '12.5',
    });
    await expect(priceRollupRow(kiro, DAY, bookOf(rows))).resolves.toEqual({
      costUsd: null,
      coverage: 0,
      priceIds: [],
      reason: UnpricedReason.NoCreditRate,
    });
    await expect(priceRollupRow(kiro, DAY, bookOf([...rows, creditRate]))).resolves.toEqual({
      costUsd: '0.5',
      coverage: 1,
      priceIds: ['3'],
      reason: null,
    });
  });

  it('prices a zero-request row of credits without dividing by zero', async () => {
    const kiro = rollup({ harness: 'kiro', requests: '0', requestsWithTokens: '0', credits: '1' });
    const cost = await priceRollupRow(kiro, DAY, bookOf([creditRate]));
    expect(cost.coverage).toBe(1);
  });
});

describe('billableUsage', () => {
  it('bills credits, not tokens, when a row has both', () => {
    const usage = billableUsage(
      rollup({ harness: 'kiro', credits: '2', tokens: { input: '1000000' } }),
    );
    expect(usage).toEqual({ kind: 'credits', provider: 'kiro', credits: '2' });
  });

  it('treats a token row with no requests as fully measured', async () => {
    const cost = await priceRollupRow(
      rollup({ requests: '0', requestsWithTokens: '0', tokens: { input: '1000000' } }),
      DAY,
      bookOf(rows),
    );
    expect(cost.coverage).toBe(1);
  });
});
