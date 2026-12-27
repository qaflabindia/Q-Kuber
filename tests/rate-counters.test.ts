/**
 * TOL-07: the copilot's rate limits count in a store several core instances can share. In-process counters,
 * the command shape sent to Valkey, the fall-back when Valkey is down, and (with VALKEY_TEST_URL set, as CI does)
 * the real thing: two instances taking from one limit at once get exactly the limit between them.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ValkeyClient, parseValkeyUrl, type RespClient } from "@kuber/auth/valkey";
import { FallbackCounters, MemoryCounters, RateLimiter, ValkeyCounters, countersFromEnv, type WindowCounters } from "../apps/core/src/copilot/governance/index.ts";

const MIN = 60_000;

describe("TOL-07 counters: in process", () => {
  it("counts events in a sliding window; the oldest leave first", async () => {
    let now = 1_000_000;
    const c = new MemoryCounters(() => now);
    expect(await c.count("k", MIN)).toBe(0);
    expect(await c.add("k", MIN)).toBe(1);
    now += 30_000; expect(await c.add("k", MIN)).toBe(2);
    now += 29_999; expect(await c.count("k", MIN)).toBe(2);             // the first is 59.999 s old
    now += 2;      expect(await c.count("k", MIN)).toBe(1);             // now 60.001 s: it has left
    expect(await c.count("other", MIN)).toBe(0);                          // keys are independent
  });

  it("take adds only below the limit, and says how many are counted", async () => {
    const c = new MemoryCounters(() => 5_000);
    expect(await c.take("k", MIN, 2)).toEqual({ ok: true, count: 1 });
    expect(await c.take("k", MIN, 2)).toEqual({ ok: true, count: 2 });
    expect(await c.take("k", MIN, 2)).toEqual({ ok: false, count: 2 });   // refused, and not counted
    expect(await c.count("k", MIN)).toBe(2);
    expect(await c.take("k", MIN, 0)).toEqual({ ok: false, count: 2 });   // a limit of zero admits nothing
  });
});

/** A client that records the commands it is sent and answers with canned replies. */
const fakeClient = (reply: (args: string[]) => unknown) => {
  const sent: string[][] = [];
  const client: RespClient = { command: async (args) => { sent.push(args); const r = reply(args); if (r instanceof Error) throw r; return r; } };
  return { client, sent };
};

describe("TOL-07 counters: the Valkey command", () => {
  it("count and take send one EVAL on one prefixed key, with the caller's clock, window, limit and a unique member", async () => {
    const { client, sent } = fakeClient((a) => (a[1]!.includes("ZCARD', KEYS[1])\nlocal limit") ? [1, 4] : 7));
    const c = new ValkeyCounters(client, () => 123_456);
    expect(await c.take("pc|t|p", MIN, 60)).toEqual({ ok: true, count: 4 });
    expect(await c.count("pc|t|p", MIN)).toBe(7);
    const [take, count] = sent;
    expect(take!.slice(0, 1)).toEqual(["EVAL"]);
    expect(take!.slice(2, 8)).toEqual(["1", "kuber:rate:pc|t|p", "123456", "60000", "60", expect.stringMatching(/^123456:[0-9a-f]{12}$/)]);
    expect(count!.slice(2, 5)).toEqual(["1", "kuber:rate:pc|t|p", "123456"]);
    await c.take("pc|t|p", MIN, 60);
    expect(sent[2]![7]).not.toBe(take![7]);                                // two events in the same millisecond are two members
  });

  it("add is a take with no limit, and a refusal reads as not ok", async () => {
    const { client, sent } = fakeClient(() => [0, 60]);
    const c = new ValkeyCounters(client, () => 1);
    expect(await c.take("k", MIN, 60)).toEqual({ ok: false, count: 60 });
    expect(await c.add("k", MIN)).toBe(60);
    expect(sent[1]![6]).toBe("-1");
  });

  it("a reply it does not understand is an error, not a pass", async () => {
    const bad = new ValkeyCounters(fakeClient(() => "OK").client);
    await expect(bad.count("k", MIN)).rejects.toThrow(/unexpected reply to COUNT/);
    await expect(bad.take("k", MIN, 1)).rejects.toThrow(/unexpected reply to TAKE/);
    await expect(new ValkeyCounters(fakeClient(() => [1]).client).take("k", MIN, 1)).rejects.toThrow(/unexpected reply to TAKE/);
  });
});

describe("TOL-07 counters: when Valkey is down", () => {
  const flaky = () => {
    let down = false;
    const inner = new MemoryCounters(() => 1_000);
    const primary: WindowCounters = {
      count: async (k, w) => { if (down) throw new Error("ECONNREFUSED"); return inner.count(k, w); },
      add: async (k, w) => { if (down) throw new Error("ECONNREFUSED"); return inner.add(k, w); },
      take: async (k, w, l) => { if (down) throw new Error("ECONNREFUSED"); return inner.take(k, w, l); },
    };
    const warnings: string[] = [];
    const fb = new FallbackCounters(primary, new MemoryCounters(() => 1_000), (m) => warnings.push(m));
    return { fb, warnings, down: (v: boolean) => { down = v; } };
  };

  it("counts in this process instead of refusing, says so once per outage, and says when it is back", async () => {
    const { fb, warnings, down } = flaky();
    expect(await fb.take("k", MIN, 2)).toEqual({ ok: true, count: 1 });
    expect(fb.degraded).toBe(false);
    down(true);
    expect(await fb.take("k", MIN, 2)).toEqual({ ok: true, count: 1 });     // the local counter starts from its own count
    expect(await fb.take("k", MIN, 2)).toEqual({ ok: true, count: 2 });
    expect(await fb.take("k", MIN, 2)).toEqual({ ok: false, count: 2 });    // the limit still bites, per process
    expect(await fb.count("k", MIN)).toBe(2);
    expect(await fb.add("j", MIN)).toBe(1);
    expect(fb.degraded).toBe(true);
    expect(warnings).toEqual(["rate limits: shared counters unavailable (ECONNREFUSED); counting in this process until they are back"]);
    down(false);
    expect(await fb.count("k", MIN)).toBe(1);                                  // the shared count again
    expect(fb.degraded).toBe(false);
    expect(warnings.at(-1)).toBe("rate limits: shared counters are back");
    expect(warnings).toHaveLength(2);
  });

  it("is chosen from the environment: the shared counters only when VALKEY_URL or REDIS_URL names a server", () => {
    expect(countersFromEnv({})).toBeInstanceOf(MemoryCounters);
    expect(countersFromEnv({ VALKEY_URL: "redis://localhost:6379" })).toBeInstanceOf(FallbackCounters);
    expect(countersFromEnv({ REDIS_URL: "rediss://valkey:6379" })).toBeInstanceOf(FallbackCounters);
  });
});

// ---------------------------------------------------------------- the real server
const URL_ = process.env.VALKEY_TEST_URL;
describe.skipIf(!URL_)("TOL-07 counters: against a real Valkey, shared by two instances", () => {
  const clients: ValkeyClient[] = [];
  let now = 1_700_000_000_000;
  const prefix = `test-${Math.random().toString(36).slice(2)}:`;
  const instance = () => { const cl = new ValkeyClient(parseValkeyUrl(URL_!)); clients.push(cl); return new ValkeyCounters(cl, () => now, prefix); };
  afterAll(async () => { for (const c of clients) await c.close?.(); });

  it("two instances racing for the last places get exactly the limit between them", async () => {
    const [a, b] = [instance(), instance()];
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? a : b).take("race", MIN, 10)));
    expect(results.filter((r) => r.ok)).toHaveLength(10);
    expect(await a.count("race", MIN)).toBe(10);
    expect(await b.count("race", MIN)).toBe(10);
    expect(results.filter((r) => r.ok).map((r) => r.count).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);   // each took a distinct place
  });

  it("the window slides on the shared set, and keys are independent", async () => {
    const a = instance(), b = instance();
    expect(await a.add("slide", MIN)).toBe(1);
    now += 30_000; expect(await b.add("slide", MIN)).toBe(2);
    now += 29_999; expect(await a.count("slide", MIN)).toBe(2);
    now += 2;      expect(await b.count("slide", MIN)).toBe(1);
    expect(await a.count("slide-other", MIN)).toBe(0);
    expect(await a.take("slide", MIN, 1)).toEqual({ ok: false, count: 1 });
  });

  it("events in the same millisecond are all counted", async () => {
    const a = instance();
    for (let i = 1; i <= 5; i++) expect(await a.add("same-ms", MIN)).toBe(i);
  });

  it("a limiter on each of two instances enforces the person's limit across both", async () => {
    const mk = () => new RateLimiter({ sessionTurnsPerMinute: 100, principalTurnsPerHour: 100, principalToolCallsPerMinute: 6, toolCallsPerTurn: 16 }, instance());
    const [x, y] = [mk(), mk()];
    const ctx = { tenant: "t", onBehalfOf: "owner:o" };
    const verdicts = await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? x : y).toolCall(ctx)));
    expect(verdicts.filter((v) => v.ok)).toHaveLength(6);                      // 6 a minute for the person, not 6 per instance
    expect(verdicts.find((v) => !v.ok)!.reason).toBe("rate limit: more than 6 tool calls a minute");
    // Turns are counted when recorded and refused when admitted, on either instance.
    const turn = { tenant: "t", sessionId: "s1", onBehalfOf: "owner:o", toolCalls: 0, toolLimitDenials: 0 };
    const tight = (c: ValkeyCounters) => new RateLimiter({ sessionTurnsPerMinute: 3, principalTurnsPerHour: 100, principalToolCallsPerMinute: 60, toolCallsPerTurn: 16 }, c);
    const [p, q] = [tight(instance()), tight(instance())];
    for (const lim of [p, q, p]) expect(await lim.turnRecorded(turn)).toEqual([]);
    expect(await q.admitTurn(turn)).toEqual({ ok: false, reason: "rate limit: more than 3 turns a minute in this session" });
    expect(await p.turnRecorded(turn)).toEqual(["rate:session_turns"]);
  });

  it("the other session and the other person are not affected", async () => {
    const lim = new RateLimiter({ sessionTurnsPerMinute: 1, principalTurnsPerHour: 100, principalToolCallsPerMinute: 60, toolCallsPerTurn: 16 }, instance());
    await lim.turnRecorded({ tenant: "t2", sessionId: "only", onBehalfOf: "owner:a", toolCalls: 0, toolLimitDenials: 0 });
    expect((await lim.admitTurn({ tenant: "t2", sessionId: "only", onBehalfOf: "owner:a" })).ok).toBe(false);
    expect((await lim.admitTurn({ tenant: "t2", sessionId: "another", onBehalfOf: "owner:a" })).ok).toBe(true);
    expect((await lim.admitTurn({ tenant: "t3", sessionId: "only", onBehalfOf: "owner:a" })).ok).toBe(true);
  });
});
