import { api } from '@fwcoach/contracts';
import { describe, expect, it } from 'vitest';

import { costTotal, mergeCostLines, type HarnessCostLine } from './cost-totals.js';
import { PriceKind, PriceUnit, TokenClass } from './price-book.js';

const price = (id: string, tokenClass: TokenClass) => ({
  id,
  kind: PriceKind.Token,
  key: 'synthetic-model',
  tokenClass,
  unitPriceUsd: '3',
  unit: PriceUnit.Per1mTokens,
  source: 'synthetic price list',
  effectiveFrom: '2026-01-01',
  effectiveTo: null,
});

describe('costTotal', () => {
  it('sums known costs exactly and weights coverage by requests', () => {
    const cost = costTotal([
      { costUsd: '0.1', requests: 10, pricedRequests: 10 },
      { costUsd: '0.2', requests: 30, pricedRequests: 15 },
      { costUsd: null, requests: 60, pricedRequests: 0 },
    ]);
    expect(cost).toEqual({ costUsd: 0.3, costCoverage: 0.25 });
    expect(api.Cost.parse(cost)).toEqual(cost);
  });

  it('is null, not zero, when nothing was priced', () => {
    expect(costTotal([{ costUsd: null, requests: 5, pricedRequests: 0 }])).toEqual({
      costUsd: null,
      costCoverage: 0,
    });
    expect(costTotal([])).toEqual({ costUsd: null, costCoverage: 0 });
  });

  it('keeps a measured zero cost as zero', () => {
    expect(costTotal([{ costUsd: '0', requests: 2, pricedRequests: 2 }])).toEqual({
      costUsd: 0,
      costCoverage: 1,
    });
  });

  it('carries explain lines only when given', () => {
    const facts = [{ costUsd: '1', requests: 1, pricedRequests: 1 }];
    expect('explain' in costTotal(facts)).toBe(false);
    expect(costTotal(facts, []).explain).toEqual([]);
  });
});

describe('mergeCostLines', () => {
  it('adds lines that share a price row across harnesses, sorted by numeric id', () => {
    const lines: HarnessCostLine[] = [
      {
        harness: 'claude-code',
        line: { price: price('10', TokenClass.Input), quantity: '1000000', costUsd: '3' },
      },
      {
        harness: 'claude-code',
        line: { price: price('9', TokenClass.Output), quantity: '1', costUsd: '0.000003' },
      },
      {
        harness: 'cursor',
        line: { price: price('10', TokenClass.Input), quantity: '0.5', costUsd: '0.0000015' },
      },
    ];
    const merged = mergeCostLines(lines);
    expect(merged.map((line) => [line.price.id, line.quantity, line.costUsd])).toEqual([
      ['9', '1', '0.000003'],
      ['10', '1000000.5', '3.0000015'],
    ]);
    for (const line of merged) expect(api.CostLine.parse(line)).toEqual(line);
  });
});
