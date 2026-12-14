import { api } from '@fwcoach/contracts';
import { describe, expect, it } from 'vitest';

import { rulesToCoach } from '@/lib/finding-severity';

function rule(name: string, severity: api.FindingSeverity, engineers: number): api.PracticeRule {
  return {
    ruleId: name,
    name,
    description: '',
    guidance: '',
    severity,
    engineers,
    findings: engineers,
    trend: [],
    departments: [],
  };
}

describe('rulesToCoach', () => {
  it('puts the most severe rules first, then sorts by name', () => {
    const rules = [
      rule('b info', api.FindingSeverity.Info, 9),
      rule('b critical', api.FindingSeverity.Critical, 1),
      rule('a warning', api.FindingSeverity.Warning, 5),
      rule('a critical', api.FindingSeverity.Critical, 2),
    ];
    expect(rulesToCoach(rules).map((r) => r.name)).toEqual([
      'a critical',
      'b critical',
      'a warning',
      'b info',
    ]);
  });

  it('leaves out rules nobody tripped', () => {
    const rules = [rule('quiet', api.FindingSeverity.Critical, 0)];
    expect(rulesToCoach(rules)).toEqual([]);
  });
});
