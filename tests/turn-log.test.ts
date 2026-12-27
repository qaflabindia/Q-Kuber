/**
 * Turn log (laksh, 19 Nov 2026: "log all the backend steps, otherwise how do you debug"): every model call with its
 * model, tokens and time, every tool call, the route and the outcome, as JSON lines that share the turn id and never
 * carry the question, arguments or figures.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Copilot, StubGovernance, type Cell } from "@kuber/core";
import { meteredReasoner, turnLog } from "../apps/core/src/copilot/turn-log.ts";
import type { Reasoner } from "../apps/core/src/copilot/reasoner-types.ts";
import { ReasonerError } from "../apps/core/src/copilot/reasoner.ts";
import { startCell, enrol } from "./helpers.ts";

const T = "turnlog", B = "main", OWNER = "owner:laksh";
const clock = { value: "2026-11-05" };
let cell: Cell, stop: () => Promise<void>;
beforeAll(async () => { ({ cell, stop } = await startCell(clock)); await enrol(cell, T, [OWNER]); await cell.gl.openBook(T, B, T, "freelancer", OWNER); await cell.settle(); });
afterAll(async () => { await stop?.(); });
afterEach(() => { vi.restoreAllMocks(); });

const usage = (tokensIn: number, tokensOut: number) => ({ model: "fake-model", tokensIn, tokensOut, ms: 12 });

describe("metered reasoner", () => {
  it("logs each model call with its model, tokens and time, and keeps totals", async () => {
    const lines: Record<string, unknown>[] = [];
    const tl = turnLog({ turnId: "t1", tenant: T, book: B }, (l) => lines.push(JSON.parse(l)));
    const inner: Reasoner = { name: "fake", async nextStep() { return { action: "final", draft: "done", usage: usage(1200, 80) }; }, async compose() { return { reply: "ok", usage: usage(300, 40) }; } };
    const seen: string[] = [];
    const r = meteredReasoner(inner, tl, () => 2, (call, u) => seen.push(`${call}:${u.tokensIn}`));
    await r.nextStep({} as never); await r.compose({} as never);
    expect(lines.map((l) => [l.kind, l.call, l.model, l.tokensIn, l.tokensOut, l.ms, l.step, l.turn])).toEqual([
      ["model", "next_step", "fake-model", 1200, 80, 12, 2, "t1"], ["model", "compose", "fake-model", 300, 40, 12, 2, "t1"]]);
    expect(seen).toEqual(["next_step:1200", "compose:300"]);
    expect(tl.totals()).toMatchObject({ modelCalls: 2, tokensIn: 1500, tokensOut: 120 });
  });
  it("logs a failed model call with its error code and rethrows", async () => {
    const lines: Record<string, unknown>[] = [];
    const tl = turnLog({ turnId: "t2", tenant: T, book: B }, (l) => lines.push(JSON.parse(l)));
    const inner: Reasoner = { name: "fake", async nextStep() { throw Object.assign(new Error("429"), { kind: "rate_limited", detail: { code: "budget_exhausted" } }); }, async compose() { return { reply: "" }; } };
    await expect(meteredReasoner(inner, tl, () => undefined).nextStep({} as never)).rejects.toThrow("429");
    expect(lines[0]).toMatchObject({ kind: "model", ok: false, error: "budget_exhausted", tokensIn: 0 });
  });
});

describe("a refused model call names the tool and the schema problem", () => {
  const refuse = (code: string, message: string, tool?: string) => Object.assign(new Error(message), { kind: "rejected", detail: { code, ...(tool ? { body: { tool } } : {}) } });
  it("logs the tool and where the arguments missed the schema, for args_invalid", async () => {
    const lines: Record<string, unknown>[] = [];
    const tl = turnLog({ turnId: "t4", tenant: T, book: B }, (l) => lines.push(JSON.parse(l)));
    const inner: Reasoner = { name: "fake", async nextStep() { throw refuse("args_invalid", "agent middleware 422 args_invalid: arguments do not match kuber_read_file's input schema: path is longer than 200 characters; shorten it", "kuber_read_file"); }, async compose() { return { reply: "" }; } };
    await expect(meteredReasoner(inner, tl, () => 4).nextStep({} as never)).rejects.toThrow();
    expect(lines[0]).toMatchObject({ ok: false, error: "args_invalid", tool: "kuber_read_file", why: "arguments do not match kuber_read_file's input schema: path is longer than 200 characters; shorten it" });
  });
  it("adds nothing for other errors, whose messages may carry model text or figures", async () => {
    const lines: Record<string, unknown>[] = [];
    const tl = turnLog({ turnId: "t5", tenant: T, book: B }, (l) => lines.push(JSON.parse(l)));
    const inner: Reasoner = { name: "fake", async nextStep() { throw refuse("ungrounded_figures", "agent middleware 422 ungrounded_figures: 91235023010.82 is not in the books", "kuber_ledger"); }, async compose() { return { reply: "" }; } };
    await expect(meteredReasoner(inner, tl, () => 4).nextStep({} as never)).rejects.toThrow();
    expect(lines[0]).toMatchObject({ ok: false, error: "ungrounded_figures" });
    expect(lines[0]).not.toHaveProperty("why"); expect(lines[0]).not.toHaveProperty("tool");
  });
});

describe("token plan, phase 1: phase, cache and prompt sections per call", () => {
  it("labels each call with its phase, carries the cache figures and section sizes, and keeps every call for the usage rows", async () => {
    const lines: Record<string, unknown>[] = [];
    const tl = turnLog({ turnId: "t3", tenant: T, book: B }, (l) => lines.push(JSON.parse(l)));
    const u = { model: "fake-model", tokensIn: 9000, tokensOut: 90, ms: 5, cacheRead: 6000, cacheWrite: 2000, lmCalls: 1, sections: { instructions: 800, catalogue: 20_000 } };
    const inner: Reasoner = { name: "fake", async nextStep() { return { action: "final", draft: "done", usage: u }; }, async compose() { return { reply: "ok", usage: { ...u, cacheRead: 0, cacheWrite: 0 } }; } };
    const r = meteredReasoner(inner, tl, () => 3);
    await r.nextStep({} as never); await r.nextStep({ phase: "check" } as never); await r.compose({} as never); await r.compose({ phase: "recompose" } as never);
    expect(lines.map((l) => l.phase)).toEqual(["step", "check", "compose", "recompose"]);
    expect(lines[0]).toMatchObject({ cacheRead: 6000, cacheWrite: 2000, lmCalls: 1, sections: { catalogue: 20_000 } });
    expect(tl.totals()).toMatchObject({ modelCalls: 4, tokensIn: 36_000, cacheRead: 12_000, cacheWrite: 4000 });
    expect(tl.calls().map((c) => c.phase)).toEqual(["step", "check", "compose", "recompose"]);
  });
});

describe("a refused model call is logged with what it cost and why its reply was unreadable (12 Dec 2026)", () => {
  it("counts the tokens and the allowance of a call the middleware refused", async () => {
    const lines: string[] = [];
    const tl = turnLog({ turnId: "t", tenant: T, book: B }, (l) => lines.push(l));
    const unreadable = ["no_decision: the reply has no decision JSON", "not_json: the decision is not valid JSON at character 70 of 90"];
    const meta = { program: "next_step", artifactId: null, artifactHash: null, model: "anthropic/x", tokensIn: 21_000, tokensOut: 900, ms: 9000, lmCalls: 2, dayTokens: 500, dayLimit: 1000, unreadable };
    const inner = { name: "mw", nextStep: async () => { throw new ReasonerError("rejected", "agent middleware 422 malformed_output: x", { status: 422, code: "malformed_output", meta, body: {} }); }, compose: async () => ({ reply: "" }) };
    await expect(meteredReasoner(inner as never, tl, () => 3).nextStep({} as never)).rejects.toThrow();
    expect(JSON.parse(lines[0]!)).toMatchObject({ ok: false, error: "malformed_output", step: 3, model: "anthropic/x", tokensIn: 21_000, tokensOut: 900, lmCalls: 2, unreadable });
    expect(tl.totals()).toMatchObject({ tokensIn: 21_000, tokensOut: 900, allowance: { used: 500, limit: 1000 } });
  });
});

describe("a copilot turn writes its route, tool calls and outcome", () => {
  it("one line per step, sharing the turn id, without the question or figures", async () => {
    const out: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => { out.push(String(s)); return true; }) as never);
    const copilot = new Copilot(cell, null, null, () => clock.value, new StubGovernance(cell));
    const question = "P&L statement with 10 years YoY trend for secret-client-name";
    await copilot.ask({ tenant: T, book: B, principal: OWNER }, question);
    vi.restoreAllMocks();
    const lines = out.join("").split("\n").filter((l) => l.includes('"log":"turn"')).map((l) => JSON.parse(l));
    const kinds = lines.map((l) => `${l.kind}:${l.status ?? l.path ?? l.outcome}`);
    expect(kinds).toEqual(["route:read", "tool:started", "tool:ok", "turn:answered"]);
    expect(new Set(lines.map((l) => l.turn)).size).toBe(1);
    expect(lines[0]).toMatchObject({ tools: ["kuber_statement_trend"], mode: "finance", budget: "chat" });
    expect(lines[2]).toMatchObject({ tool: "kuber_statement_trend", reversibility: "none" });
    expect(typeof lines[2].ms).toBe("number");
    expect(lines[3]).toMatchObject({ tools: 1, toolFailures: 0, modelCalls: 0, tokensIn: 0 });
    expect(out.join("")).not.toContain("secret-client-name");
  });
});
