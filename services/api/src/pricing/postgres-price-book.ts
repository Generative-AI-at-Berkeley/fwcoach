import type pg from 'pg';
import { z } from 'zod';

import { price } from './price.js';
import {
  PriceKind,
  PriceUnit,
  TokenClass,
  type PriceBook,
  type PricedUsage,
  type PriceTable,
  type Usage,
} from './price-book.js';

type Queryable = Pick<pg.Pool | pg.PoolClient, 'query'>;

// The table's check constraints already hold these to the same sets. Parsing
// here means a value added in a migration but not in the code fails loudly.
const Row = z.object({
  id: z.string(),
  kind: z.enum(PriceKind),
  key: z.string(),
  tokenClass: z.enum(TokenClass).nullable(),
  unitPriceUsd: z.string(),
  unit: z.enum(PriceUnit),
  source: z.string(),
  effectiveFrom: z.iso.date(),
  effectiveTo: z.iso.date().nullable(),
});

/**
 * The price book over `app.price_book`, as one snapshot. `load` reads the
 * whole table once: it is small (a few rows per model and price change), and
 * a job pricing a day of rollups must see the same prices for every row.
 */
export class PostgresPriceBook implements PriceBook {
  private constructor(private readonly table: PriceTable) {}

  static async load(db: Queryable): Promise<PostgresPriceBook> {
    // One round trip for both tables: the rollup job calls this once per day
    // it rebuilds.
    const { rows } = await db.query<{ prices: unknown; aliases: Record<string, string> }>(
      `select
         (select coalesce(jsonb_agg(jsonb_build_object(
            'id', id::text, 'kind', kind, 'key', key, 'tokenClass', token_class,
            'unitPriceUsd', unit_price_usd::text, 'unit', unit, 'source', source,
            'effectiveFrom', effective_from::text, 'effectiveTo', effective_to::text)), '[]')
          from app.price_book) as prices,
         (select coalesce(jsonb_object_agg(alias, price_key), '{}')
          from app.model_alias) as aliases`,
    );
    const loaded = rows[0];
    if (loaded === undefined) throw new Error('The price book query returned no row.');
    return new PostgresPriceBook({
      rows: z.array(Row).parse(loaded.prices),
      aliases: new Map(Object.entries(loaded.aliases)),
    });
  }

  price(usage: Usage, at: Date): Promise<PricedUsage> {
    return Promise.resolve(price(usage, at, this.table));
  }
}
