import { api } from '@fwcoach/contracts';

/**
 * How each finding severity reads on screen. `order` puts the rules worth
 * coaching first. It orders rules, never people.
 */
export const SEVERITY_META: Record<
  api.FindingSeverity,
  { label: string; tone: 'negative' | 'caution' | 'neutral'; order: number }
> = {
  [api.FindingSeverity.Critical]: { label: 'Critical', tone: 'negative', order: 0 },
  [api.FindingSeverity.Warning]: { label: 'Warning', tone: 'caution', order: 1 },
  [api.FindingSeverity.Info]: { label: 'Info', tone: 'neutral', order: 2 },
};

/** Rules with findings, most severe first, then by name. */
export function rulesToCoach(rules: readonly api.PracticeRule[]): api.PracticeRule[] {
  return rules
    .filter((rule) => rule.engineers > 0)
    .sort(
      (a, b) =>
        SEVERITY_META[a.severity].order - SEVERITY_META[b.severity].order ||
        a.name.localeCompare(b.name),
    );
}
