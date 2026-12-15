/**
 * Per-device token bucket. Each upload costs one token; a device starts with
 * `burst` tokens and earns them back at `perMinute`. In memory, because this
 * is the mock: the real pipeline's limits live in Freshworks' gateway, and
 * their numbers are unknown, so both are configuration.
 *
 * The defaults let a device flush every 5 minutes with plenty of room for
 * retries and a backlog after a weekend offline, while a device stuck in a
 * tight loop gets pushed back within seconds.
 */
export interface RateLimit {
  perMinute: number;
  burst: number;
}

interface Bucket {
  tokens: number;
  at: number;
}

export type Decision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

// Past this many tracked devices, a take() also drops buckets that have
// refilled completely, since a full bucket and no bucket mean the same thing.
const SWEEP_AT = 10_000;

export class TokenBuckets {
  private readonly buckets = new Map<string, Bucket>();
  private readonly perMs: number;

  constructor(
    private readonly limit: RateLimit,
    private readonly now: () => number = Date.now,
  ) {
    this.perMs = limit.perMinute / 60_000;
  }

  take(deviceId: string): Decision {
    const now = this.now();
    if (this.buckets.size > SWEEP_AT) this.sweep(now);
    const bucket = this.refill(this.buckets.get(deviceId), now);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      this.buckets.set(deviceId, bucket);
      return { allowed: true };
    }
    this.buckets.set(deviceId, bucket);
    // Whole seconds, rounded up, and at least one: Retry-After is an integer
    // and a client must not come back before a token exists.
    const retryAfterSeconds = Math.max(1, Math.ceil((1 - bucket.tokens) / this.perMs / 1000));
    return { allowed: false, retryAfterSeconds };
  }

  private refill(bucket: Bucket | undefined, now: number): Bucket {
    if (bucket === undefined) return { tokens: this.limit.burst, at: now };
    const tokens = Math.min(this.limit.burst, bucket.tokens + (now - bucket.at) * this.perMs);
    return { tokens, at: now };
  }

  private sweep(now: number): void {
    for (const [device, bucket] of this.buckets) {
      if (this.refill(bucket, now).tokens >= this.limit.burst) this.buckets.delete(device);
    }
  }
}
