import { api, Harness } from '@fwcoach/contracts';

/** Display names for every harness. A new harness fails the type check here until it has one. */
const HARNESS_LABEL: Record<Harness, string> = {
  [Harness.ClaudeCode]: 'Claude Code',
  [Harness.Cursor]: 'Cursor IDE',
  [Harness.CursorAgent]: 'Cursor Agent',
  [Harness.Kiro]: 'Kiro',
};

export function harnessLabel(harness: string): string {
  return harness in HARNESS_LABEL ? HARNESS_LABEL[harness as Harness] : harness;
}

const TOKEN_CLASS_LABEL: Record<api.TokenClass, string> = {
  [api.TokenClass.Input]: 'Input tokens',
  [api.TokenClass.Output]: 'Output tokens',
  [api.TokenClass.CacheRead]: 'Cache reads',
  [api.TokenClass.CacheWrite]: 'Cache writes',
};

const PRICE_UNIT_LABEL: Record<api.PriceUnit, string> = {
  [api.PriceUnit.Per1mTokens]: 'per 1M tokens',
  [api.PriceUnit.PerCredit]: 'per credit',
  [api.PriceUnit.PerGpuHour]: 'per GPU hour',
};

/** A price line's quantity is in the unit its price is quoted for. */
const QUANTITY_UNIT_LABEL: Record<api.PriceUnit, string> = {
  [api.PriceUnit.Per1mTokens]: 'tokens',
  [api.PriceUnit.PerCredit]: 'credits',
  [api.PriceUnit.PerGpuHour]: 'GPU seconds',
};

/** "Output tokens", or what a price with no token class counts. */
export function priceClassLabel(price: api.CostLine['price']): string {
  if (price.tokenClass !== null) return TOKEN_CLASS_LABEL[price.tokenClass];
  return price.kind === api.PriceKind.Credit ? 'Credits' : 'GPU time';
}

export function priceUnitLabel(unit: api.PriceUnit): string {
  return PRICE_UNIT_LABEL[unit];
}

export function quantityUnitLabel(unit: api.PriceUnit): string {
  return QUANTITY_UNIT_LABEL[unit];
}
