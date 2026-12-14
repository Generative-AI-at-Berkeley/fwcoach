import { describe, expect, it } from 'vitest';

import { price, resolveModel, rowInEffect } from './price.js';
import {
  PriceKind,
  PriceUnit,
  TokenClass,
  UnpricedReason,
  type PriceRow,
  type PriceTable,
} from './price-book.js';

let nextId = 1;
function row(over: Partial<PriceRow>): PriceRow {
  return {
    id: String(nextId++),
    kind: PriceKind.Token,
    key: 'model-a',
    tokenClass: TokenClass.Input,
    unitPriceUsd: '3',
    unit: PriceUnit.Per1mTokens,
    source: 'synthetic price list',
    effectiveFrom: '2026-01-01',
    effectiveTo: null,
    ...over,
  };
}
const table = (rows: PriceRow[], aliases: [string, string][] = []): PriceTable => ({
  rows,
  aliases: new Map(aliases),
});
const at = (day: string) => new Date(`${day}T12:00:00Z`);

const input = row({ tokenClass: TokenClass.Input, unitPriceUsd: '3' });
const output = row({ tokenClass: TokenClass.Output, unitPriceUsd: '15' });
const cacheRead = row({ tokenClass: TokenClass.CacheRead, unitPriceUsd: '0.30' });
const cacheWrite = row({ tokenClass: TokenClass.CacheWrite, unitPriceUsd: '3.75' });
const fullModel = table([input, output, cacheRead, cacheWrite]);

describe('price: tokens', () => {
  it('prices every class, and the lines sum to the cost', () => {
    const result = price(
      {
        kind: 'tokens',
        model: 'model-a',
        tokens: {
          input: '1000000',
          output: '200000',
          cache_read: '5000000',
          cache_write: '100000',
        },
      },
      at('2026-03-01'),
      fullModel,
    );
    expect(result).toEqual({
      costUsd: '7.875',
      coverage: 1,
      lines: [
        { price: input, quantity: '1000000', costUsd: '3' },
        { price: output, quantity: '200000', costUsd: '3' },
        { price: cacheRead, quantity: '5000000', costUsd: '1.5' },
        { price: cacheWrite, quantity: '100000', costUsd: '0.375' },
      ],
    });
  });

  it('keeps sub-cent costs exact instead of rounding them', () => {
    const result = price(
      { kind: 'tokens', model: 'model-a', tokens: { cache_read: '1' } },
      at('2026-03-01'),
      fullModel,
    );
    expect(result.costUsd).toBe('0.0000003');
  });

  it('gives an unknown model a null cost and a reason, never zero', () => {
    const result = price(
      { kind: 'tokens', model: 'model-unknown', tokens: { input: '500', output: '500' } },
      at('2026-03-01'),
      fullModel,
    );
    expect(result).toEqual({
      costUsd: null,
      coverage: 0,
      lines: [],
      reason: UnpricedReason.NoPriceForModel,
    });
  });

  it.each(['model-a-20260101', 'MODEL-A', 'model-a ', 'model', 'vendor.model-a'])(
    'does not match %j to a similar key',
    (model) => {
      const result = price(
        { kind: 'tokens', model, tokens: { input: '1000' } },
        at('2026-03-01'),
        fullModel,
      );
      expect(result.costUsd).toBeNull();
      expect(result.reason).toBe(UnpricedReason.NoPriceForModel);
    },
  );

  it('prices a listed alias as its key', () => {
    const result = price(
      { kind: 'tokens', model: 'model-a-20260101', tokens: { input: '1000000' } },
      at('2026-03-01'),
      table([input], [['model-a-20260101', 'model-a']]),
    );
    expect(result.costUsd).toBe('3');
    expect(result.lines[0]?.price).toBe(input);
  });

  it('prices the classes that have a row and lowers coverage for the rest', () => {
    const result = price(
      { kind: 'tokens', model: 'model-a', tokens: { input: '750', cache_write: '250' } },
      at('2026-03-01'),
      table([input]),
    );
    expect(result.costUsd).toBe('0.00225');
    expect(result.coverage).toBe(0.75);
    expect(result.reason).toBe(UnpricedReason.NoPriceForModel);
    expect(result.lines).toHaveLength(1);
  });

  it('prices measured zero tokens at zero, fully covered', () => {
    const result = price(
      { kind: 'tokens', model: 'model-a', tokens: { input: '0' } },
      at('2026-03-01'),
      fullModel,
    );
    expect(result).toEqual({
      costUsd: '0',
      coverage: 1,
      lines: [{ price: input, quantity: '0', costUsd: '0' }],
    });
  });

  it('does not call zero tokens of an unknown model covered', () => {
    const result = price(
      { kind: 'tokens', model: 'model-unknown', tokens: { input: '0' } },
      at('2026-03-01'),
      fullModel,
    );
    expect(result).toMatchObject({ costUsd: null, coverage: 0 });
  });

  it('does not price usage with no token counts', () => {
    const result = price(
      { kind: 'tokens', model: 'model-a', tokens: {} },
      at('2026-03-01'),
      fullModel,
    );
    expect(result).toEqual({
      costUsd: null,
      coverage: 0,
      lines: [],
      reason: UnpricedReason.NoPriceForModel,
    });
  });

  it('rejects a negative or malformed quantity', () => {
    for (const bad of ['-5', '1e3', '']) {
      expect(() =>
        price(
          { kind: 'tokens', model: 'model-a', tokens: { input: bad } },
          at('2026-03-01'),
          fullModel,
        ),
      ).toThrow(/Not a plain non-negative decimal/);
    }
  });
});

describe('price: credits', () => {
  const rate = row({
    kind: PriceKind.Credit,
    key: 'kiro',
    tokenClass: null,
    unitPriceUsd: '0.04',
    unit: PriceUnit.PerCredit,
  });

  it('leaves cost null when the provider has no rate', () => {
    const result = price(
      { kind: 'credits', provider: 'kiro', credits: '12.5' },
      at('2026-03-01'),
      table([]),
    );
    expect(result).toEqual({
      costUsd: null,
      coverage: 0,
      lines: [],
      reason: UnpricedReason.NoCreditRate,
    });
  });

  it('prices credits once a rate exists', () => {
    const result = price(
      { kind: 'credits', provider: 'kiro', credits: '12.53' },
      at('2026-03-01'),
      table([rate]),
    );
    expect(result).toEqual({
      costUsd: '0.5012',
      coverage: 1,
      lines: [{ price: rate, quantity: '12.53', costUsd: '0.5012' }],
    });
  });

  it('does not use another provider rate', () => {
    const result = price(
      { kind: 'credits', provider: 'other', credits: '1' },
      at('2026-03-01'),
      table([rate]),
    );
    expect(result.costUsd).toBeNull();
  });
});

describe('price: gpu', () => {
  const rate = row({
    kind: PriceKind.Gpu,
    key: 'gpu-pool-a',
    tokenClass: null,
    unitPriceUsd: '2.50',
    unit: PriceUnit.PerGpuHour,
  });

  it('prices GPU seconds by the hour', () => {
    const result = price(
      { kind: 'gpu', deployment: 'gpu-pool-a', gpuSeconds: '5400' },
      at('2026-03-01'),
      table([rate]),
    );
    expect(result.costUsd).toBe('3.75');
    expect(result.coverage).toBe(1);
  });

  it('rounds a cost that does not divide evenly at twelve places', () => {
    const result = price(
      { kind: 'gpu', deployment: 'gpu-pool-a', gpuSeconds: '1' },
      at('2026-03-01'),
      table([rate]),
    );
    expect(result.costUsd).toBe('0.000694444444');
  });

  it('leaves cost null for a deployment with no rate', () => {
    const result = price(
      { kind: 'gpu', deployment: 'gpu-pool-b', gpuSeconds: '60' },
      at('2026-03-01'),
      table([rate]),
    );
    expect(result).toMatchObject({
      costUsd: null,
      coverage: 0,
      reason: UnpricedReason.NoGpuConfig,
    });
  });
});

describe('price: bad input', () => {
  it('throws on a usage kind it does not know', () => {
    const usage = { kind: 'minutes', amount: '1' } as unknown as Parameters<typeof price>[0];
    expect(() => price(usage, at('2026-03-01'), table([]))).toThrow(/Unexpected value/);
  });

  it('throws on a unit it does not know', () => {
    const odd = row({ unit: 'per_request' as PriceUnit });
    expect(() =>
      price(
        { kind: 'tokens', model: 'model-a', tokens: { input: '1' } },
        at('2026-03-01'),
        table([odd]),
      ),
    ).toThrow(/Unexpected value/);
  });
});

describe('rowInEffect', () => {
  const find = (rows: PriceRow[], day: string) =>
    rowInEffect(rows, PriceKind.Token, 'model-a', TokenClass.Input, day);

  it('uses the row in effect on the day, so a price change keeps old days on the old price', () => {
    const old = row({ effectiveFrom: '2026-01-01', unitPriceUsd: '3' });
    const current = row({ effectiveFrom: '2026-06-01', unitPriceUsd: '2' });
    expect(find([old, current], '2026-05-31')).toBe(old);
    expect(find([old, current], '2026-06-01')).toBe(current);
    expect(find([current, old], '2026-12-01')).toBe(current);
  });

  it('has no price before the first row', () => {
    expect(find([row({ effectiveFrom: '2026-01-01' })], '2025-12-31')).toBeUndefined();
  });

  it('treats effectiveTo as exclusive, and a gap between rows as unpriced', () => {
    const first = row({ effectiveFrom: '2026-01-01', effectiveTo: '2026-02-01' });
    const second = row({ effectiveFrom: '2026-03-01' });
    expect(find([first, second], '2026-01-31')).toBe(first);
    expect(find([first, second], '2026-02-01')).toBeUndefined();
    expect(find([first, second], '2026-02-15')).toBeUndefined();
    expect(find([first, second], '2026-03-01')).toBe(second);
  });

  it('falls back to an open older row when a newer one has ended', () => {
    const open = row({ effectiveFrom: '2026-01-01' });
    const promo = row({ effectiveFrom: '2026-02-01', effectiveTo: '2026-03-01' });
    expect(find([open, promo], '2026-02-10')).toBe(promo);
    expect(find([open, promo], '2026-03-10')).toBe(open);
  });

  it('picks the higher id between two rows with the same start, whatever the order', () => {
    const wrong = row({ id: '9', unitPriceUsd: '30' });
    const corrected = row({ id: '10', unitPriceUsd: '3' });
    expect(find([wrong, corrected], '2026-03-01')).toBe(corrected);
    expect(find([corrected, wrong], '2026-03-01')).toBe(corrected);
  });

  it('ignores rows of another kind, key or class', () => {
    const rows = [
      row({ kind: PriceKind.Credit, tokenClass: null }),
      row({ key: 'model-b' }),
      row({ tokenClass: TokenClass.Output }),
    ];
    expect(find(rows, '2026-03-01')).toBeUndefined();
  });

  it('reads the day in UTC', () => {
    const current = row({ effectiveFrom: '2026-06-01' });
    const usage = { kind: 'tokens', model: 'model-a', tokens: { input: '1000000' } } as const;
    expect(price(usage, new Date('2026-05-31T23:59:59Z'), table([current])).costUsd).toBeNull();
    expect(price(usage, new Date('2026-06-01T00:00:00Z'), table([current])).costUsd).toBe('3');
  });
});

describe('resolveModel', () => {
  it('returns the alias target, or the ID itself when it is not listed', () => {
    const aliases = new Map([['a-2026', 'a']]);
    expect(resolveModel('a-2026', aliases)).toBe('a');
    expect(resolveModel('a', aliases)).toBe('a');
    expect(resolveModel('A-2026', aliases)).toBe('A-2026');
  });
});
