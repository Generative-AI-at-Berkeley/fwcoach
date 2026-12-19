import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { ChartValue, niceMax, TrendChart, type TrendSeries } from '@/components/common/charts';
import { ItemList } from '@/components/common/item-list';

const days = ['2026-12-01', '2026-12-02', '2026-12-03'];

/** Every text node of the chart: axis ticks, point label and the screen reader summary. */
function chartText(values: readonly number[], value: ChartValue): string[] {
  const series: TrendSeries[] = [{ label: 'This period', kind: 'primary', values }];
  const html = renderToStaticMarkup(createElement(TrendChart, { days, series, unit: 'x', value }));
  return [...html.matchAll(/>([^<]+)</g)].map((m) => m[1] ?? '');
}

describe('TrendChart', () => {
  it('reads a count as a whole number on the point label, axis and summary', () => {
    // A 7-day average of a count is fractional. It still reads as a count.
    const text = chartText([12, 12.6, 13], ChartValue.Count);
    expect(text).toContain('13');
    expect(text.filter((t) => /\d\.\d/.test(t))).toEqual([]);
  });

  it('keeps the middle tick of a count whole', () => {
    for (const top of [5, 9, 13, 21, 25, 45, 230])
      expect(niceMax(top, ChartValue.Count) % 2, String(top)).toBe(0);
    const text = chartText([0, 3, 5], ChartValue.Count);
    expect(text.filter((t) => /\d\.\d/.test(t))).toEqual([]);
  });

  it('reads tokens compact, a cost in dollars and a share as a percent', () => {
    expect(chartText([1000, 1500, 2500], ChartValue.Tokens)).toContain('2.5K');
    expect(chartText([1, 2, 12.5], ChartValue.Cost)).toContain('$12.50');
    const shares = chartText([0.2, 0.3, 0.4], ChartValue.Percent);
    expect(shares).toContain('40%');
    expect(shares).toContain('100%');
  });
});

describe('ItemList', () => {
  it('puts each item in its own element, so a line breaks only between items', () => {
    const html = renderToStaticMarkup(
      createElement(ItemList, { items: ['syn-1-dept-1 2', 'syn-1-dept-3 1'] }),
    );
    expect([...html.matchAll(/<li>([^<]*)<\/li>/g)].map((m) => m[1])).toEqual([
      'syn-1-dept-1 2',
      'syn-1-dept-3 1',
    ]);
  });
});
