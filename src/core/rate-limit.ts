/** Per-key token bucket. Deterministic given the clock. */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; updated: number }>();

  constructor(
    private readonly capacity: number,
    private readonly refillPerMinute: number,
    private readonly now: () => number = Date.now,
  ) {}

  take(key: string): boolean {
    const t = this.now();
    const b = this.buckets.get(key) ?? { tokens: this.capacity, updated: t };
    b.tokens = Math.min(this.capacity, b.tokens + ((t - b.updated) / 60000) * this.refillPerMinute);
    b.updated = t;
    const ok = b.tokens >= 1;
    if (ok) b.tokens -= 1;
    this.buckets.set(key, b);
    // Bound memory if many distinct IDs hit us: drop buckets that have fully refilled.
    if (this.buckets.size > 1000) {
      for (const [k, v] of this.buckets) {
        if (v.tokens + ((t - v.updated) / 60000) * this.refillPerMinute >= this.capacity) this.buckets.delete(k);
      }
    }
    return ok;
  }
}
