import { randomUUID } from 'node:crypto';

import { afterAll, describe, expect, it } from 'vitest';

import { createPool } from '../db.js';
import { PostgresPriceBook } from './postgres-price-book.js';
import { UnpricedReason } from './price-book.js';
import { loadSeed, type PriceSeed } from './seed.js';

const url = process.env['APP_DATABASE_URL'];

describe.runIf(url)('PostgresPriceBook', () => {
  const pool = createPool(url ?? '');
  afterAll(() => pool.end());
  const price = async (...args: Parameters<PostgresPriceBook['price']>) =>
    (await PostgresPriceBook.load(pool)).price(...args);

  const seed = (over: Partial<PriceSeed>): PriceSeed => ({
    retrievedOn: '2026-12-14',
    assumptions: [],
    tokenPrices: [],
    creditRates: [],
    gpuRates: [],
    aliases: [],
    ...over,
  });
  const dated = {
    source: 'synthetic price list',
    effectiveFrom: '2020-01-01',
    effectiveTo: '2021-01-01',
  };

  it('prices tokens from the table, through an alias, and agrees with numeric in SQL', async () => {
    const model = `model-${randomUUID()}`;
    const alias = `${model}-20260101`;
    await loadSeed(
      pool,
      seed({
        tokenPrices: [{ model, input: '3', output: '15.00', ...dated }],
        aliases: [{ alias, priceKey: model, source: 'synthetic model list' }],
      }),
    );

    const priced = await price(
      { kind: 'tokens', model: alias, tokens: { input: '1000001', output: '1' } },
      new Date('2020-03-01T00:00:00Z'),
    );
    expect(priced.costUsd).toBe('3.000018');
    expect(priced.coverage).toBe(1);
    expect(priced.lines.map((l) => l.price.source)).toEqual([dated.source, dated.source]);

    const { rows } = await pool.query<{ same: boolean }>(
      `select sum(u.q * p.unit_price_usd / 1000000) = $2::numeric as same
       from app.price_book p
       join (values ('input', 1000001), ('output', 1)) as u(token_class, q) using (token_class)
       where p.key = $1`,
      [model, priced.costUsd],
    );
    expect(rows[0]?.same).toBe(true);
  });

  it('leaves credits unpriced until a rate is added, then prices them', async () => {
    const provider = `provider-${randomUUID()}`;
    const usage = { kind: 'credits', provider, credits: '40.25' } as const;
    const at = new Date('2020-03-01T00:00:00Z');

    await expect(price(usage, at)).resolves.toEqual({
      costUsd: null,
      coverage: 0,
      lines: [],
      reason: UnpricedReason.NoCreditRate,
    });

    await loadSeed(pool, seed({ creditRates: [{ provider, usdPerCredit: '0.04', ...dated }] }));
    await expect(price(usage, at)).resolves.toMatchObject({ costUsd: '1.61', coverage: 1 });
  });

  it('uses the newest row after a price change, and the old row for old days', async () => {
    const deployment = `gpu-${randomUUID()}`;
    await loadSeed(pool, seed({ gpuRates: [{ deployment, usdPerGpuHour: '2', ...dated }] }));
    await loadSeed(
      pool,
      seed({
        gpuRates: [
          {
            deployment,
            usdPerGpuHour: '3',
            source: dated.source,
            effectiveFrom: '2020-06-01',
            effectiveTo: '2021-01-01',
          },
        ],
      }),
    );
    const usage = { kind: 'gpu', deployment, gpuSeconds: '3600' } as const;
    await expect(price(usage, new Date('2020-05-31T00:00:00Z'))).resolves.toMatchObject({
      costUsd: '2',
    });
    await expect(price(usage, new Date('2020-06-01T00:00:00Z'))).resolves.toMatchObject({
      costUsd: '3',
    });
  });

  it('keeps pricing from its snapshot after the table changes', async () => {
    const provider = `provider-${randomUUID()}`;
    const book = await PostgresPriceBook.load(pool);
    await loadSeed(pool, seed({ creditRates: [{ provider, usdPerCredit: '1', ...dated }] }));
    const usage = { kind: 'credits', provider, credits: '2' } as const;
    await expect(book.price(usage, new Date('2020-03-01T00:00:00Z'))).resolves.toMatchObject({
      costUsd: null,
    });
    await expect(price(usage, new Date('2020-03-01T00:00:00Z'))).resolves.toMatchObject({
      costUsd: '2',
    });
  });
});
