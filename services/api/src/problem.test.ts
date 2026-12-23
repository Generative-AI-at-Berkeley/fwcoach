import { describe, expect, it } from 'vitest';

import { ProblemDetail } from './problem.js';

describe('ProblemDetail', () => {
  // AGENTS.md section 3: an error says what broke, then what to do.
  it.each(Object.entries(ProblemDetail))('%s says what broke and what to do', (_name, detail) => {
    const sentences = detail.split(/(?<=\.) /);
    expect(sentences.length).toBeGreaterThanOrEqual(2);
    for (const sentence of sentences) expect(sentence).toMatch(/^[A-Z].*\.$/);
  });

  it.each(Object.entries(ProblemDetail))('%s names no host or table', (_name, detail) => {
    expect(detail).not.toMatch(/https?:|\bapp\.[a-z_]+/);
  });

  it('tells someone refused a leader, or sent to a missing org unit, what to do', () => {
    expect(ProblemDetail.LeaderOutOfScope).toBe(
      'You cannot view this leader for these dates. You can view yourself and leaders who report to you. Check the link and dates, or ask a platform admin for access.',
    );
    expect(ProblemDetail.OrgNotFound).toBe('No org unit has that ID. Check the link.');
  });
});
