/**
 * Fixed-window rate limits, in process memory. One web and one core process serve an instance today; with more than
 * one replica, back this with Valkey so the counts are shared. Memory is bounded: expired windows are swept, and past
 * `maxKeys` the oldest keys are dropped (a flood of distinct keys cannot exhaust memory).
 */
export interface Limit { /** Requests allowed per window. */ max: number; /** Window length in milliseconds. */ windowMs: number }
export interface Verdict { ok: boolean; /** Seconds until the window resets, when refused. */ retryAfter: number; remaining: number }

export class RateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();
  constructor(private readonly opts: { maxKeys?: number; now?: () => number } = {}) {}

  private now() { return this.opts.now?.() ?? Date.now(); }

  /** Count one request for `key` against `limit`; refused requests are counted too (a refused client keeps waiting). */
  hit(key: string, limit: Limit): Verdict {
    const now = this.now();
    let w = this.windows.get(key);
    if (!w || w.resetAt <= now) {
      if (w) this.windows.delete(key);
      w = { count: 0, resetAt: now + limit.windowMs };
      this.windows.set(key, w);
      this.bound(now);
    }
    w.count += 1;
    return { ok: w.count <= limit.max, retryAfter: Math.max(1, Math.ceil((w.resetAt - now) / 1000)), remaining: Math.max(0, limit.max - w.count) };
  }

  /** The current count for `key` without counting a request. */
  peek(key: string, limit: Limit): Verdict {
    const now = this.now(), w = this.windows.get(key);
    const count = w && w.resetAt > now ? w.count : 0;
    return { ok: count < limit.max, retryAfter: w && w.resetAt > now ? Math.max(1, Math.ceil((w.resetAt - now) / 1000)) : 0, remaining: Math.max(0, limit.max - count) };
  }

  get size() { return this.windows.size; }

  private bound(now: number) {
    const max = this.opts.maxKeys ?? 100_000;
    if (this.windows.size <= max) return;
    for (const [k, w] of this.windows) if (w.resetAt <= now) this.windows.delete(k);
    // Map iteration is insertion order: drop the oldest windows first.
    for (const k of this.windows.keys()) { if (this.windows.size <= max) break; this.windows.delete(k); }
  }
}
