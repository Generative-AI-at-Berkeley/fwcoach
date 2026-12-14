import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';

import { createPool } from '../db.js';
import { loadSeed, readSeed, type PriceSeed } from './seed.js';

const url = process.env['APP_DATABASE_URL'];
const DEFAULT_SEED = fileURLToPath(
  new URL('../../../../db/seeds/price_book.json', import.meta.url),
);

// price_book is insert-only and shared by every test file, so each test
// prices its own made-up key and never asserts on the whole table.
function seedFor(model: string, input: string, alias?: { alias: string; priceKey: string }) {
  return {
    retrievedOn: '2026-12-14',
    assumptions: [],
    tokenPrices: [
      {
        model,
        input,
        source: 'synthetic price list',
        effectiveFrom: '2020-01-01',
        effectiveTo: '2021-01-01',
      },
    ],
    creditRates: [],
    gpuRates: [],
    aliases: alias ? [{ ...alias, source: 'synthetic model list' }] : [],
  } satisfies PriceSeed;
}

describe.runIf(url)('price book seed', () => {
  const pool = createPool(url ?? '');
  afterAll(() => pool.end());

  const pricesFor = async (key: string) => {
    const { rows } = await pool.query<{ unit_price_usd: string }>(
      'select unit_price_usd::text from app.price_book where key = $1 order by id',
      [key],
    );
    return rows.map((r) => r.unit_price_usd);
  };

  it('loads the default seed, and loading it again writes nothing', async () => {
    const seed = await readSeed(DEFAULT_SEED);
    await loadSeed(pool, seed);
    await expect(loadSeed(pool, seed)).resolves.toBe(0);

    const { rows } = await pool.query<{ token_class: string; source: string }>(
      "select token_class, source from app.price_book where key = 'claude-opus-5-5' order by 1",
    );
    expect(rows.map((r) => r.token_class)).toEqual([
      'cache_read',
      'cache_write',
      'input',
      'output',
    ]);
    for (const row of rows) expect(row.source).toMatch(/^https:\/\//);
  });

  it('writes a new row for a changed price and keeps the old one', async () => {
    const model = `model-${randomUUID()}`;
    await expect(loadSeed(pool, seedFor(model, '3'))).resolves.toBe(1);
    await expect(loadSeed(pool, seedFor(model, '3.00'))).resolves.toBe(0);
    await expect(loadSeed(pool, seedFor(model, '4'))).resolves.toBe(1);
    expect(await pricesFor(model)).toEqual(['3', '4']);
  });

  it('refuses to repoint an alias, and writes none of that seed', async () => {
    const model = `model-${randomUUID()}`;
    const alias = `alias-${randomUUID()}`;
    await loadSeed(pool, seedFor(model, '3', { alias, priceKey: model }));
    await expect(loadSeed(pool, seedFor(model, '3', { alias, priceKey: model }))).resolves.toBe(0);

    const other = `model-${randomUUID()}`;
    await expect(loadSeed(pool, seedFor(other, '9', { alias, priceKey: other }))).rejects.toThrow(
      /already maps to/,
    );
    expect(await pricesFor(other)).toEqual([]);
  });

  it.each([
    ['a blank source', ['token', 'm', 'input', '1', 'per_1m_tokens', ' ', '2026-01-01', null]],
    ['a negative price', ['token', 'm', 'input', '-1', 'per_1m_tokens', 's', '2026-01-01', null]],
    [
      'a token price without a class',
      ['token', 'm', null, '1', 'per_1m_tokens', 's', '2026-01-01', null],
    ],
    [
      'a credit rate with a class',
      ['credit', 'p', 'input', '1', 'per_credit', 's', '2026-01-01', null],
    ],
    ['a unit of another kind', ['gpu', 'd', null, '1', 'per_credit', 's', '2026-01-01', null]],
    [
      'an end before the start',
      ['gpu', 'd', null, '1', 'per_gpu_hour', 's', '2026-01-02', '2026-01-01'],
    ],
  ])('the table rejects %s', async (_case, values) => {
    await expect(
      pool.query(
        `insert into app.price_book
           (kind, key, token_class, unit_price_usd, unit, source, effective_from, effective_to)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        values,
      ),
    ).rejects.toThrow(/violates check constraint/);
  });

  it('never edits or deletes a price or an alias', async () => {
    const model = `model-${randomUUID()}`;
    const alias = `alias-${randomUUID()}`;
    await loadSeed(pool, seedFor(model, '3', { alias, priceKey: model }));
    await expect(
      pool.query('update app.price_book set unit_price_usd = 0 where key = $1', [model]),
    ).rejects.toThrow(/permission denied/);
    await expect(pool.query('delete from app.price_book where key = $1', [model])).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      pool.query('delete from app.model_alias where alias = $1', [alias]),
    ).rejects.toThrow(/permission denied/);
  });
});
