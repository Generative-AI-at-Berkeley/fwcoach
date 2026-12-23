import { describe, expect, it } from 'vitest';

import { Cost, problem, Problem, ProblemType, typedProblem, UnpricedReason } from './common.js';

describe('problem', () => {
  it('builds an RFC 9457 body that the Problem schema accepts', () => {
    const body = problem(404, 'No such engineer.');
    expect(body).toEqual({
      type: 'about:blank',
      title: 'Not Found',
      status: 404,
      detail: 'No such engineer.',
    });
    expect(Problem.parse(body)).toEqual(body);
  });

  it('carries the request id when one is given', () => {
    const body = problem(500, 'Server error.', 'req-1');
    expect(body.requestId).toBe('req-1');
    expect(Problem.parse(body)).toEqual(body);
    expect('requestId' in problem(500, 'Server error.')).toBe(false);
  });

  it('falls back to a generic title for a status it has no phrase for', () => {
    expect(problem(418, 'x').title).toBe('Client Error');
    expect(problem(599, 'x').title).toBe('Server Error');
  });

  it('still parses a body with only status and detail', () => {
    expect(Problem.parse({ status: 403, detail: 'No access.' })).toEqual({
      status: 403,
      detail: 'No access.',
    });
  });
});

describe('typedProblem', () => {
  it('names its type and a title for the type, not the status', () => {
    const body = typedProblem(ProblemType.RuleCatalogMissing, 503, 'No rules.', 'req-1');
    expect(body).toEqual({
      type: ProblemType.RuleCatalogMissing,
      title: 'No practice rules installed',
      status: 503,
      detail: 'No rules.',
      requestId: 'req-1',
    });
    expect(Problem.parse(body)).toEqual(body);
  });
});

describe('Cost', () => {
  it('carries an unpriced reason with a null cost', () => {
    const cost = { costUsd: null, costCoverage: 0, unpricedReason: UnpricedReason.NoCreditRate };
    expect(Cost.parse(cost)).toEqual(cost);
  });

  it('rejects an unpriced reason on a priced cost', () => {
    const cost = { costUsd: 1, costCoverage: 0.5, unpricedReason: UnpricedReason.NoPriceForModel };
    expect(Cost.safeParse(cost).success).toBe(false);
  });

  it('rejects a reason the rollup does not record', () => {
    expect(Cost.safeParse({ costUsd: null, costCoverage: 0, unpricedReason: 'free' }).success).toBe(
      false,
    );
  });
});
