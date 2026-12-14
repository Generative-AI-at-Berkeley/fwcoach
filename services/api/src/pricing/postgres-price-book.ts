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
    const prices = await db.query(
      `select id::text as id, kind, key, token_class as "tokenClass",
         unit_price_usd::text as "unitPriceUsd", unit, source,
         effective_from::text as "effectiveFrom", effective_to::text as "effectiveTo"
       from app.price_book`,
    );
    const aliases = await db.query<{ alias: string; price_key: string }>(
      'select alias, price_key from app.model_alias',
    );
    return new PostgresPriceBook({
      rows: z.array(Row).parse(prices.rows),
      aliases: new Map(aliases.rows.map((r) => [r.alias, r.price_key])),
    });
  }

  price(usage: Usage, at: Date): Promise<PricedUsage> {
    return Promise.resolve(price(usage, at, this.table));
  }
}
