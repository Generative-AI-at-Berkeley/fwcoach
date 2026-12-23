import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { add, formatDecimal, parseDecimal, ratio, ZERO } from './decimal.js';
import { price } from './price.js';
import { TokenClass, type PriceTable } from './price-book.js';
import { readSeed, seedRows } from './seed.js';

/**
 * Spec check: one harness's estimate lands within 10% of its invoice. The
 * fixture is synthetic until someone has a real bill. Swapping in real
 * numbers is a change to fixtures/invoice.json only: every number this test
 * checks comes from that file.
 */
const Invoice = z.strictObject({
  note: z.string(),
  harness: z.string(),
  invoiceTotalUsd: z.string(),
  /** What the default price book makes of `usage`. Pinned so a seed price change shows here. */
  expectedEstimateUsd: z.string(),
  usage: z.array(
    z.strictObject({
      day: z.iso.date(),
      model: z.string(),
      tokens: z.partialRecord(z.enum(TokenClass), z.string()),
    }),
  ),
});

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

async function defaultTable(): Promise<PriceTable> {
  const seed = await readSeed(path('../../../../db/seeds/price_book.json'));
  return {
    rows: seedRows(seed).map((row, index) => ({ ...row, id: String(index + 1) })),
    aliases: new Map(seed.aliases.map((a) => [a.alias, a.priceKey])),
  };
}

const invoice = Invoice.parse(JSON.parse(await readFile(path('./fixtures/invoice.json'), 'utf8')));

describe(`invoice reconciliation, ${invoice.harness}`, () => {
  it('prices the fixture usage within 10% of the fixture invoice, with nothing unpriced', async () => {
    const table = await defaultTable();

    let estimate = ZERO;
    for (const { day, model, tokens } of invoice.usage) {
      const priced = price({ kind: 'tokens', model, tokens }, new Date(`${day}T00:00:00Z`), table);
      // An estimate that skipped usage would land close by accident.
      expect(priced.coverage, `${model} on ${day}`).toBe(1);
      estimate = add(estimate, parseDecimal(priced.costUsd ?? ''));
    }

    expect(formatDecimal(estimate)).toBe(invoice.expectedEstimateUsd);
    const share = ratio(estimate, parseDecimal(invoice.invoiceTotalUsd));
    expect(Math.abs(share - 1)).toBeLessThanOrEqual(0.1);
  });
});
