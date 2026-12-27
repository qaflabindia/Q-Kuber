/**
 * Rate-limit counters shared by every core instance (TOL-07). Each key is a Valkey sorted set of event times;
 * one Lua step trims the window, counts, and (for `take`) adds the event only below the limit, so two instances
 * cannot both take the last place. Times come from the caller's clock: instances are assumed to agree within a
 * second or two (NTP), which is far inside the one-minute and one-hour windows.
 *
 * If Valkey cannot be reached the limiter degrades to counting in this process (the behaviour before counters
 * were shared) and says so once per outage, rather than refusing every turn: a rate limit that stops the
 * product when its store blips is worse than one that is briefly per-instance.
 */
import { randomBytes } from "node:crypto";
import { ValkeyClient, parseValkeyUrl, type RespClient } from "@kuber/auth/valkey";
import { readFileSync } from "node:fs";
import { MemoryCounters, type WindowCounters } from "./recorder.ts";

/** KEYS[1] key; ARGV: now, windowMs, limit (-1: no limit), member. Returns {taken, count}. */
const TAKE = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', tonumber(ARGV[1]) - tonumber(ARGV[2]))
local n = redis.call('ZCARD', KEYS[1])
local limit = tonumber(ARGV[3])
if limit >= 0 and n >= limit then return {0, n} end
redis.call('ZADD', KEYS[1], ARGV[1], ARGV[4])
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return {1, n + 1}`;
/** KEYS[1] key; ARGV: now, windowMs. Returns the count. */
const COUNT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', tonumber(ARGV[1]) - tonumber(ARGV[2]))
return redis.call('ZCARD', KEYS[1])`;

export class ValkeyCounters implements WindowCounters {
  constructor(private client: RespClient, private now: () => number = Date.now, private prefix = "kuber:rate:") {}
  private member() { return `${this.now()}:${randomBytes(6).toString("hex")}`; }
  private async run(script: string, key: string, args: (string | number)[]): Promise<unknown> {
    return this.client.command(["EVAL", script, "1", this.prefix + key, ...args.map(String)]);
  }
  async count(key: string, windowMs: number): Promise<number> {
    const r = await this.run(COUNT, key, [this.now(), windowMs]);
    if (typeof r !== "number") throw new Error(`unexpected reply to COUNT: ${JSON.stringify(r)}`);
    return r;
  }
  async add(key: string, windowMs: number): Promise<number> { return (await this.take(key, windowMs, -1)).count; }
  async take(key: string, windowMs: number, limit: number): Promise<{ ok: boolean; count: number }> {
    const r = await this.run(TAKE, key, [this.now(), windowMs, limit, this.member()]);
    if (!Array.isArray(r) || typeof r[0] !== "number" || typeof r[1] !== "number") throw new Error(`unexpected reply to TAKE: ${JSON.stringify(r)}`);
    return { ok: r[0] === 1, count: r[1] };
  }
  async close() { await this.client.close?.(); }
}

/** The shared counters when they work, this process's own when they do not. */
export class FallbackCounters implements WindowCounters {
  /** True while the shared store is failing. */
  degraded = false;
  constructor(private primary: WindowCounters, private local: WindowCounters = new MemoryCounters(), private warn: (m: string) => void = (m) => console.warn(m)) {}
  private async via<T>(f: (c: WindowCounters) => Promise<T>): Promise<T> {
    try {
      const r = await f(this.primary);
      if (this.degraded) { this.degraded = false; this.warn("rate limits: shared counters are back"); }
      return r;
    } catch (e) {
      if (!this.degraded) { this.degraded = true; this.warn(`rate limits: shared counters unavailable (${e instanceof Error ? e.message : String(e)}); counting in this process until they are back`); }
      return f(this.local);
    }
  }
  count(key: string, ms: number) { return this.via((c) => c.count(key, ms)); }
  add(key: string, ms: number) { return this.via((c) => c.add(key, ms)); }
  take(key: string, ms: number, limit: number) { return this.via((c) => c.take(key, ms, limit)); }
}

/** Shared counters when VALKEY_URL (or REDIS_URL) is set, otherwise in-process (one instance only). */
export function countersFromEnv(env: Record<string, string | undefined> = process.env, now: () => number = Date.now): WindowCounters {
  const url = env.VALKEY_URL || env.REDIS_URL;
  if (!url) return new MemoryCounters(now);
  const o = parseValkeyUrl(url);
  if (o.password === undefined && env.VALKEY_PASSWORD) o.password = env.VALKEY_PASSWORD;
  if (env.VALKEY_TLS_CA) o.ca = readFileSync(env.VALKEY_TLS_CA);
  return new FallbackCounters(new ValkeyCounters(new ValkeyClient(o), now), new MemoryCounters(now));
}
