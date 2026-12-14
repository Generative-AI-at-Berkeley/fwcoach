import { readFile } from 'node:fs/promises';

import type pg from 'pg';
import { z } from 'zod';

import { PriceKind, PriceUnit, TokenClass, type PriceRow } from './price-book.js';

/** Plain decimal digits, so a price goes to `numeric` exactly as written. */
const decimal = z.string().regex(/^\d+(\.\d+)?$/, 'Write prices as plain decimals, like "12.50".');
const name = z.string().trim().min(1);
// Every rate cites where it came from. A row without a source does not parse.
const sourced = { source: name, effectiveFrom: z.iso.date(), effectiveTo: z.iso.date().optional() };

/**
 * The shape of db/seeds/price_book.json. Token prices are per million tokens,
 * one entry per model. A class left out has no price: usage in that class is
 * unpriced, not free.
 */
export const PriceSeed = z.strictObject({
  /** The day the sources were read. */
  retrievedOn: z.iso.date(),
  /** What a reader must know before trusting a cost built on these rows. */
  assumptions: z.array(name),
  tokenPrices: z.array(
    z.strictObject({
      model: name,
      input: decimal.optional(),
      output: decimal.optional(),
      cacheRead: decimal.optional(),
      cacheWrite: decimal.optional(),
      ...sourced,
    }),
  ),
  creditRates: z.array(z.strictObject({ provider: name, usdPerCredit: decimal, ...sourced })),
  gpuRates: z.array(z.strictObject({ deployment: name, usdPerGpuHour: decimal, ...sourced })),
  aliases: z.array(z.strictObject({ alias: name, priceKey: name, source: name })),
});
export type PriceSeed = z.infer<typeof PriceSeed>;

export type SeedRow = Omit<PriceRow, 'id'>;

export async function readSeed(path: string): Promise<PriceSeed> {
  const parsed = PriceSeed.safeParse(JSON.parse(await readFile(path, 'utf8')));
  if (!parsed.success) {
    throw new Error(`Invalid price seed ${path}.\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

/** Flattens the seed into price_book rows. */
export function seedRows(seed: PriceSeed): SeedRow[] {
  const rows: SeedRow[] = [];
  for (const { model, source, effectiveFrom, effectiveTo, ...prices } of seed.tokenPrices) {
    const byClass: [TokenClass, string | undefined][] = [
      [TokenClass.Input, prices.input],
      [TokenClass.Output, prices.output],
      [TokenClass.CacheRead, prices.cacheRead],
      [TokenClass.CacheWrite, prices.cacheWrite],
    ];
    for (const [tokenClass, unitPriceUsd] of byClass) {
      if (unitPriceUsd === undefined) continue;
      rows.push({
        kind: PriceKind.Token,
        key: model,
        tokenClass,
        unitPriceUsd,
        unit: PriceUnit.Per1mTokens,
        source,
        effectiveFrom,
        effectiveTo: effectiveTo ?? null,
      });
    }
  }
  for (const rate of seed.creditRates) {
    rows.push({
      kind: PriceKind.Credit,
      key: rate.provider,
      tokenClass: null,
      unitPriceUsd: rate.usdPerCredit,
      unit: PriceUnit.PerCredit,
      source: rate.source,
      effectiveFrom: rate.effectiveFrom,
      effectiveTo: rate.effectiveTo ?? null,
    });
  }
  for (const rate of seed.gpuRates) {
    rows.push({
      kind: PriceKind.Gpu,
      key: rate.deployment,
      tokenClass: null,
      unitPriceUsd: rate.usdPerGpuHour,
      unit: PriceUnit.PerGpuHour,
      source: rate.source,
      effectiveFrom: rate.effectiveFrom,
      effectiveTo: rate.effectiveTo ?? null,
    });
  }
  return rows;
}

// A row is written only when it differs from the newest row for the same
// kind, key, class and start date. Loading the same seed twice writes nothing.
// A changed price writes a new row, which wins because its id is higher.
const insertPrice = `
  insert into app.price_book
    (kind, key, token_class, unit_price_usd, unit, source, effective_from, effective_to)
  select $1, $2, $3, $4::numeric, $5, $6, $7::date, $8::date
  where not exists (
    select from (
      select unit_price_usd, source, effective_to from app.price_book
      where kind = $1 and key = $2 and token_class is not distinct from $3
        and effective_from = $7::date
      order by id desc limit 1
    ) newest
    where newest.unit_price_usd = $4::numeric and newest.source = $6
      and newest.effective_to is not distinct from $8::date
  )`;

/**
 * Loads the seed into price_book and model_alias. Safe to re-run. Resolves to
 * the number of rows written.
 */
export async function loadSeed(pool: pg.Pool, seed: PriceSeed): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    // One loader at a time, so two runs cannot both decide a row is missing.
    await client.query("select pg_advisory_xact_lock(hashtext('app.price_book.seed'))");
    let written = 0;
    for (const row of seedRows(seed)) {
      const result = await client.query(insertPrice, [
        row.kind,
        row.key,
        row.tokenClass,
        row.unitPriceUsd,
        row.unit,
        row.source,
        row.effectiveFrom,
        row.effectiveTo,
      ]);
      written += result.rowCount ?? 0;
    }
    for (const { alias, priceKey, source } of seed.aliases) {
      const result = await client.query(
        `insert into app.model_alias (alias, price_key, source) values ($1, $2, $3)
         on conflict (alias) do nothing`,
        [alias, priceKey, source],
      );
      written += result.rowCount ?? 0;
      if (result.rowCount === 0) await assertSameAlias(client, alias, priceKey);
    }
    await client.query('commit');
    return written;
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}

async function assertSameAlias(client: pg.PoolClient, alias: string, priceKey: string) {
  const { rows } = await client.query<{ price_key: string }>(
    'select price_key from app.model_alias where alias = $1',
    [alias],
  );
  const existing = rows[0]?.price_key;
  if (existing !== priceKey) {
    throw new Error(
      `Alias "${alias}" already maps to "${existing ?? ''}", not "${priceKey}". Changing an alias takes a migration, because it moves past costs.`,
    );
  }
}
