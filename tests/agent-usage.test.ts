import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Cell } from "@kuber/core";
import { Usage } from "../apps/core/src/agent/usage.ts";
import { startCell, enrol } from "./helpers.ts";

const T = "t-usage", P = "owner:usage", Q = "owner:other";
let cell: Cell, stop: () => Promise<void>;
beforeAll(async () => { ({ cell, stop } = await startCell({ value: "2026-11-19" })); await enrol(cell, T, [P, Q]); });
afterAll(async () => { await stop?.(); });

const turn = (turnId: string, o: Partial<Parameters<Usage["record"]>[0]> = {}) => ({
  tenant: T, turnId, book: "main", principal: P, taskId: null, mode: "finance", engine: "agent-mw", model: "m-1", outcome: "answered",
  modelCalls: 2, tokensIn: 1000, tokensOut: 100, tools: 1, ms: 900, ...o });

describe("agent token usage", () => {
  it("records model turns once, skips turns without a model, and totals today by model and mode", async () => {
    const u = new Usage(cell);
    await u.record(turn("a"));
    await u.record(turn("a"));
    await u.record(turn("b", { mode: "administration", model: "m-2", tokensIn: 500, tokensOut: 50, taskId: "task-1" }));
    await u.record(turn("c", { modelCalls: 0 }));
    await u.record(turn("d", { principal: Q }));
    const v = await u.view(T, "main", P);
    expect(v.today).toMatchObject({ tokensIn: 2500, tokensOut: 250, total: 2750, turns: 3, allowance: null, allowanceSource: "none" });
    expect(v.byMode.map((m) => [m.mode, m.tokensIn])).toEqual([["administration", 500], ["finance", 2000]]);
    expect(v.byModel[0]).toMatchObject({ model: "m-1", turns: 2 });
    expect(v.recent.map((r) => r.turnId).sort()).toEqual(["a", "b"]);
    expect(v.recent.find((r) => r.turnId === "b")?.task).toBe(true);
    expect(v.today.counted).toBeNull();
  });

  it("shows the middleware's latest count against the allowance, which can exceed the turns' own tokens", async () => {
    const u = new Usage(cell);
    await u.record(turn("e", { allowance: { used: 9000, limit: 2_000_000 } }));
    await u.record(turn("f", { allowance: { used: 12_500, limit: 2_000_000 } }));
    const v = await u.view(T, "main", P);
    expect(v.today.counted).toMatchObject({ used: 12_500, limit: 2_000_000 });
  });
});

describe("token plan, phase 1: usage per model call", () => {
  it("keeps every model call of a task with its phase, cache figures and prompt sections, and totals the cache on the turn", async () => {
    const u = new Usage(cell), task = "5b0f2c1e-0000-4000-8000-000000000001";
    await u.record(turn("g", { taskId: task, modelCalls: 3, tokensIn: 30_000, tokensOut: 900, cacheRead: 12_000, cacheWrite: 4_000, calls: [
      { kind: "model", call: "next_step", phase: "step", model: "m-1", tokensIn: 12_000, tokensOut: 300, ms: 1200, step: 1, ok: true, cacheRead: 0, cacheWrite: 4_000, lmCalls: 1,
        sections: { instructions: 8000, catalogue: 22_000, prior_steps: 0, mandate: 1500 } },
      { kind: "model", call: "next_step", phase: "check", model: "m-1", tokensIn: 14_000, tokensOut: 400, ms: 1500, step: 2, ok: true, cacheRead: 12_000, cacheWrite: 0, lmCalls: 2 },
      { kind: "model", call: "compose", model: "m-1", tokensIn: 4_000, tokensOut: 200, ms: 700.4, ok: false, error: "model_timeout" },
    ] }));
    await u.record(turn("g", { taskId: task, calls: [{ kind: "model", call: "compose", model: "m-1", tokensIn: 1, tokensOut: 1, ms: 1, ok: true }] }));
    const calls = await u.calls(T, "main", { taskId: task });
    expect(calls.map((c) => [c.seq, c.call, c.phase, c.step, c.ok])).toEqual([[0, "next_step", "step", 1, true], [1, "next_step", "check", 2, true], [2, "compose", "compose", null, false]]);
    expect(calls[0]).toMatchObject({ tokensIn: 12_000, cacheWrite: 4_000, lmCalls: 1, sections: { catalogue: 22_000, mandate: 1500 } });
    expect(calls[1]).toMatchObject({ cacheRead: 12_000, lmCalls: 2, sections: null });
    expect(calls[2]).toMatchObject({ error: "model_timeout", ms: 700, lmCalls: null });
    expect(await u.calls(T, "main", { turnId: "g" })).toHaveLength(3);
    expect(await u.calls(T, "other-book", { taskId: task })).toEqual([]);
    expect(await u.calls(T, "main", {})).toEqual([]);
    const [row] = await cell.store.tenantTx(T, (tx) => tx<{ cache_read: string; cache_write: string }[]>`SELECT cache_read, cache_write FROM agent.turn_usage WHERE tenant_id=${T} AND turn_id='g'`);
    expect([Number(row!.cache_read), Number(row!.cache_write)]).toEqual([12_000, 4_000]);
  });
});
