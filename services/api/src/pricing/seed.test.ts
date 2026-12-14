import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { PriceKind, PriceUnit, TokenClass } from './price-book.js';
import { PriceSeed, readSeed, seedRows } from './seed.js';

const DEFAULT_SEED = fileURLToPath(
  new URL('../../../../db/seeds/price_book.json', import.meta.url),
);

const empty: PriceSeed = {
  retrievedOn: '2026-12-14',
  assumptions: [],
  tokenPrices: [],
  creditRates: [],
  gpuRates: [],
  aliases: [],
};
const dated = { source: 'synthetic price list', effectiveFrom: '2026-01-01' };

describe('default price seed', () => {
  it('parses, and every row and alias cites a source', async () => {
    const seed = await readSeed(DEFAULT_SEED);
    const rows = seedRows(seed);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.source).toMatch(/^https:\/\//);
    for (const alias of seed.aliases) expect(alias.source).toMatch(/^https:\/\//);
  });

  it('has no alias that points at a key without a price', async () => {
    const seed = await readSeed(DEFAULT_SEED);
    const keys = new Set(seed.tokenPrices.map((p) => p.model));
    for (const alias of seed.aliases) expect(keys).toContain(alias.priceKey);
  });

  it('carries no credit or GPU rate until one is sourced', async () => {
    const seed = await readSeed(DEFAULT_SEED);
    expect(seed.creditRates).toEqual([]);
    expect(seed.gpuRates).toEqual([]);
  });
});

describe('PriceSeed', () => {
  it.each([undefined, '', '   '])('rejects a rate whose source is %j', (source) => {
    const seed = {
      ...empty,
      creditRates: [
        { provider: 'kiro', usdPerCredit: '0.01', effectiveFrom: '2026-01-01', source },
      ],
    };
    expect(PriceSeed.safeParse(seed).success).toBe(false);
  });

  it('rejects an alias without a source', () => {
    const seed = { ...empty, aliases: [{ alias: 'a', priceKey: 'b' }] };
    expect(PriceSeed.safeParse(seed).success).toBe(false);
  });

  it.each(['1e-6', '-1', '$3', '3.', 3])('rejects the price %j', (input) => {
    const seed = { ...empty, tokenPrices: [{ model: 'm', input, ...dated }] };
    expect(PriceSeed.safeParse(seed).success).toBe(false);
  });
});

describe('seedRows', () => {
  it('writes one row per token class that has a price, and none for the rest', () => {
    const rows = seedRows({
      ...empty,
      tokenPrices: [{ model: 'm', input: '3', cacheRead: '0.30', ...dated }],
    });
    expect(rows).toEqual([
      {
        kind: PriceKind.Token,
        key: 'm',
        tokenClass: TokenClass.Input,
        unitPriceUsd: '3',
        unit: PriceUnit.Per1mTokens,
        source: dated.source,
        effectiveFrom: '2026-01-01',
        effectiveTo: null,
      },
      expect.objectContaining({ tokenClass: TokenClass.CacheRead, unitPriceUsd: '0.30' }),
    ]);
  });

  it('writes credit and GPU rates with their units and end dates', () => {
    const rows = seedRows({
      ...empty,
      creditRates: [
        { provider: 'kiro', usdPerCredit: '0.01', ...dated, effectiveTo: '2026-06-01' },
      ],
      gpuRates: [{ deployment: 'gpu-pool-a', usdPerGpuHour: '2.50', ...dated }],
    });
    expect(rows).toEqual([
      expect.objectContaining({
        kind: PriceKind.Credit,
        key: 'kiro',
        tokenClass: null,
        unit: PriceUnit.PerCredit,
        effectiveTo: '2026-06-01',
      }),
      expect.objectContaining({
        kind: PriceKind.Gpu,
        key: 'gpu-pool-a',
        tokenClass: null,
        unit: PriceUnit.PerGpuHour,
        effectiveTo: null,
      }),
    ]);
  });
});
