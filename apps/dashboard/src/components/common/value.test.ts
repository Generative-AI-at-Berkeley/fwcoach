import { api } from '@fwcoach/contracts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { CostValue } from '@/components/common/value';
import { formatUsd, NOT_PRICED } from '@/lib/format';

function text(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

describe('CostValue', () => {
  it('shows a cost with its coverage', () => {
    const html = renderToStaticMarkup(
      createElement(CostValue, { cost: { costUsd: 12.5, costCoverage: 0.75 } }),
    );
    expect(text(html)).toBe(`${formatUsd(12.5)} 75% of usage priced`);
  });

  it('shows Not priced for a null cost, still with its coverage', () => {
    const html = renderToStaticMarkup(
      createElement(CostValue, { cost: { costUsd: null, costCoverage: 0 } }),
    );
    expect(text(html)).toBe(`${NOT_PRICED} 0% of usage priced`);
  });

  it('says why on hover when the API gives an unpriced reason', () => {
    const generic = renderToStaticMarkup(
      createElement(CostValue, { cost: { costUsd: null, costCoverage: 0 } }),
    );
    const html = renderToStaticMarkup(
      createElement(CostValue, {
        cost: { costUsd: null, costCoverage: 0, unpricedReason: api.UnpricedReason.NoCreditRate },
      }),
    );
    expect(text(html)).toBe(`${NOT_PRICED} 0% of usage priced`);
    expect(html).toContain('title="No sourced rate exists for these credits yet');
    expect(html).not.toBe(generic);
  });
});
