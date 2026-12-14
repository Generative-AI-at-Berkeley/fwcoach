import { describe, expect, it } from 'vitest';

import { TokenBuckets } from './rate-limit.js';

function clock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('TokenBuckets', () => {
  it('allows the burst, then refuses with a whole-second Retry-After', () => {
    const c = clock();
    const buckets = new TokenBuckets({ perMinute: 6, burst: 3 }, c.now);
    expect([1, 2, 3].map(() => buckets.take('dev_a').allowed)).toEqual([true, true, true]);
    // 6 per minute is one token every 10 s.
    expect(buckets.take('dev_a')).toEqual({ allowed: false, retryAfterSeconds: 10 });
  });

  it('earns tokens back at the configured rate, never above the burst', () => {
    const c = clock();
    const buckets = new TokenBuckets({ perMinute: 6, burst: 2 }, c.now);
    buckets.take('dev_a');
    buckets.take('dev_a');
    c.advance(9_000);
    expect(buckets.take('dev_a')).toEqual({ allowed: false, retryAfterSeconds: 1 });
    c.advance(1_000);
    expect(buckets.take('dev_a').allowed).toBe(true);
    c.advance(3_600_000);
    expect([1, 2, 3].map(() => buckets.take('dev_a').allowed)).toEqual([true, true, false]);
  });

  it("keeps one device from using up another device's tokens", () => {
    const buckets = new TokenBuckets({ perMinute: 1, burst: 1 }, clock().now);
    expect(buckets.take('dev_a').allowed).toBe(true);
    expect(buckets.take('dev_a').allowed).toBe(false);
    expect(buckets.take('dev_b').allowed).toBe(true);
  });

  it('never asks a client to retry in less than a second', () => {
    const c = clock();
    const buckets = new TokenBuckets({ perMinute: 600, burst: 1 }, c.now);
    buckets.take('dev_a');
    c.advance(50);
    expect(buckets.take('dev_a')).toEqual({ allowed: false, retryAfterSeconds: 1 });
  });
});
