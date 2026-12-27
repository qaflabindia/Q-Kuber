/**
 * AGT-37: the agent recovers and finishes multi-year work. The multi-year statement read (one tool call for a
 * 10-year YoY question), the router sending trend questions to it instead of the single-year statement, and the
 * retry of passing model failures (the loop and orchestrator behaviour is in agent-collaboration and orchestrator).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuid } from "@kuber/contracts";
import { COPILOT } from "@kuber/identity";
import { Copilot, StubGovernance, kuberTools, route, type Cell } from "@kuber/core";
import { resilientReasoner, transientModelFailure } from "../apps/core/src/copilot/resilient.ts";
import type { Reasoner } from "../apps/core/src/copilot/reasoner-types.ts";
import { settleReason } from "../apps/core/src/orchestrator/index.ts";
import { yoyPercent } from "../apps/core/src/agent-tools.ts";
import { startCell, enrol } from "./helpers.ts";

const T = "agentrecovery", B = "main", OWNER = "owner:laksh";
const clock = { value: "2026-11-05" };
let cell: Cell, stop: () => Promise<void>;
const post = (date: string, amount: string, income = true) => cell.gl.execute(T, B, { kind: "PostJournal", journalId: uuid(), txnDate: date, narration: income ? "Fees" : "Hosting", voucherType: "journal",
  lines: income ? [{ accountId: "BANK", amount, dimensions: {} }, { accountId: "FEES", amount: `-${amount}`, dimensions: {} }] : [{ accountId: "BIZEXP", amount, dimensions: {} }, { accountId: "BANK", amount: `-${amount}`, dimensions: {} }] }, { principal: OWNER });

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  await enrol(cell, T, [OWNER]);
  await cell.gl.openBook(T, B, T, "freelancer", OWNER);
  // FY 2024-25: fees 1,00,000; FY 2025-26: fees 1,50,000, expenses 20,000; FY 2026-27 so far: fees 2,00,000
  await post("2024-06-10", "10000000"); await post("2025-07-01", "15000000"); await post("2025-08-01", "2000000", false); await post("2026-05-01", "20000000");
  await cell.settle();
});
afterAll(async () => { await stop?.(); });

describe("multi-year statement read (AGT-37)", () => {
  it("rounds YoY percentages to the nearest hundredth instead of cutting them off", () => {
    expect(yoyPercent(948772352n, 865072430n)).toBe("9.68%");   // 9.6754%
    expect(yoyPercent(830746675n, 806502260n)).toBe("3.01%");   // 3.0061%
    expect(yoyPercent(249225426n, 250200462n)).toBe("-0.39%");  // -0.3897%
    expect(yoyPercent(150n, 100n)).toBe("50.00%");
    expect(yoyPercent(1n, 0n)).toBe("n/a");
  });

  const who = { tenant: T, book: B, principal: COPILOT, onBehalfOf: OWNER };
  const run = (args: Record<string, unknown>) => kuberTools(cell, who, () => clock.value).find((t) => t.name === "kuber_statement_trend")!.run(args);

  it("reads profit and loss for consecutive fiscal years with YoY change and growth, in one call", async () => {
    const r = await run({ years: 3, endYear: "2026-11-05" });
    expect(r.isError).toBeFalsy();
    const data = r.data as { years: { label: string }[]; statements: { totals: Record<string, string> }[] };
    expect(data.years).toHaveLength(3);
    expect(data.years.map((y) => y.label).join(" ")).toMatch(/2024.*2025.*2026/);
    expect(r.text).toContain("Year-on-year change of totals");
    expect(r.text).toContain("Compound annual growth");
    expect(r.text).toContain("₹1,00,000");
    expect(r.text).toContain("₹2,00,000");
    // fees grew 50% from FY 2024-25 to FY 2025-26
    expect(r.text).toContain("50.00%");
    expect(r.summary).toMatch(/3 fiscal years/);
  });

  it("defaults to 10 complete years (the year in progress is named, not compared) and does balance sheets at each year end", async () => {
    const pnl = await run({});
    const d = pnl.data as { years: { label: string }[]; excludedInProgress?: string };
    expect(d.years).toHaveLength(10);
    expect(d.years.at(-1)!.label).toMatch(/2025/);
    expect(d.excludedInProgress).toMatch(/2026/);
    expect(pnl.summary).toMatch(/still in progress/);
    const bs = await run({ kind: "balance_sheet", years: 2 });
    expect((bs.data as { kind: string }).kind).toBe("balance_sheet");
    expect(bs.text).toContain("Balance sheet by fiscal year");
  });

  it("cash position as of a past date (19 Nov 2026: a year-end board pack must not use today's cash)", async () => {
    const cash = kuberTools(cell, who, () => clock.value).find((t) => t.name === "kuber_cash_position")!;
    const r = await cash.run({ asOf: "2025-12-31" });
    const d = r.data as { asOf: string; cash: string };
    expect(d.asOf).toBe("2025-12-31");
    expect(d.cash).toBe("23000000");                 // fees 1,00,000 + 1,50,000 - expenses 20,000 by then (FY 2026-27 fees are later)
    expect(r.summary).toMatch(/as of 2025-12-31: ₹2,30,000/);
    const today = await cash.run({});
    expect((today.data as { cash: string }).cash).toBe("43000000");
  });
  it("refuses a span outside 2..15 years", async () => {
    await expect(run({ years: 40 })).rejects.toThrow();
  });
});

describe("router sends trend questions to the multi-year read (AGT-37)", () => {
  const r = (text: string) => route(text, clock.value, ["BANK", "FEES", "BIZEXP"], { fyStartMonth: 4 });
  it.each([
    ["P&L statement with 10 years YoY trend", { kind: "pnl", years: 10 }],
    ["profit and loss trend for the last 5 years", { kind: "pnl", years: 5 }],
    ["year on year profit", { kind: "pnl", years: 10 }],
    ["balance sheet over 3 years", { kind: "balance_sheet", years: 3 }],
  ])("%s", (text, args) => {
    expect(r(text)).toMatchObject({ kind: "read", calls: [{ tool: "kuber_statement_trend", args }] });
  });
  it("the period selected on screen does not end a multi-year trend (19 Nov 2026: FY 2026-27 in progress was the last column)", () => {
    const sel = (text: string) => route(text, clock.value, ["BANK"], { fyStartMonth: 4, selectedPeriod: { from: "2026-04-01", to: "2026-11-19" } });
    for (const text of ["Can you provide me a P&L statement, with 10 years YoY on an excel report - Keep them on landscape.", "Generate P&L statement with 10 YoY"]) {
      const call = (sel(text) as { calls: { tool: string; args: Record<string, unknown> }[] }).calls[0]!;
      expect(call.tool).toBe("kuber_statement_trend");
      expect(call.args.endYear).toBeUndefined();
    }
    expect(sel("P&L for 10 years ending 2026-03-31")).toMatchObject({ calls: [{ args: { endYear: "2026-03-31" } }] });
  });
  it("a single-year question still gets the single-year statement", () => {
    expect(r("profit and loss this year")).toMatchObject({ kind: "read", calls: [{ tool: "kuber_profit_and_loss" }] });
  });
  it("answers the 10-year YoY question in chat from the books, without a model", async () => {
    const copilot = new Copilot(cell, null, null, () => clock.value, new StubGovernance(cell));
    const a = await copilot.ask({ tenant: T, book: B, principal: OWNER }, "P&L statement with 10 years YoY trend");
    expect(a.outcome).toBe("answered");
    expect(a.answeredFrom).toEqual(["kuber_statement_trend"]);
    expect(a.cards[0]!.title).toMatch(/Profit and loss trend/);
  });
});

describe("model unavailable for a whole task (AGT-37)", () => {
  it("in chat, a question the rules recognise is still answered from the books when the model is down", async () => {
    const down = { name: "fake:down", async nextStep() { throw Object.assign(new Error("agent middleware 503"), { kind: "unavailable", detail: { status: 503, code: "upstream_unavailable" } }); }, async compose() { return { reply: "" }; } };
    const a = await new Copilot(cell, down, null, () => clock.value, new StubGovernance(cell)).ask({ tenant: T, book: B, principal: OWNER }, "P&L statement with 10 years YoY trend");
    expect(a.outcome).toBe("answered");
    expect(a.engine).toBe("rules");
    expect(a.answeredFrom).toEqual(["kuber_statement_trend"]);
    expect(a.reply).toMatch(/built-in rules/);
  });
  it("in chat with the model down, the rules' read runs once and the answer is printed once", async () => {
    const down = { name: "fake:down", async nextStep() { throw Object.assign(new Error("agent middleware 503"), { kind: "unavailable", detail: { status: 503, code: "provider_auth_failed" } }); }, async compose() { return { reply: "" }; } };
    const a = await new Copilot(cell, down, null, () => clock.value, new StubGovernance(cell)).ask({ tenant: T, book: B, principal: OWNER }, "cash position ?");
    expect(a.trace).toEqual([{ tool: "kuber_cash_position", ok: true }]);
    expect(a.reply.match(/Cash and bank\b/g) ?? []).toHaveLength(1);
    expect(a.reply).toMatch(/built-in rules/);
  });
  it("answers from the books with the rules when the goal is one they cover, and says why", async () => {
    const down = { name: "fake:down", async nextStep() { throw Object.assign(new Error("agent middleware 429 budget_exhausted"), { kind: "rate_limited", detail: { status: 429, code: "budget_exhausted" } }); }, async compose() { return { reply: "" }; } };
    const copilot = new Copilot(cell, down, null, () => clock.value, new StubGovernance(cell));
    const a = await copilot.ask({ tenant: T, book: B, principal: OWNER }, "Prepare the P&L statement with a 10 year YoY trend", [], { budget: "task" });
    expect(a.outcome).toBe("answered");
    expect(a.answeredFrom).toEqual(["kuber_statement_trend"]);
    expect(a.reply).toMatch(/daily model token allowance is used up/);
    expect(settleReason(a).status).toBe("completed");
    const other = await copilot.ask({ tenant: T, book: B, principal: OWNER }, "Tell me something interesting about my finances lately", [], { budget: "task" });
    expect(other.outcome).toBe("error");
    expect(other.reply).toMatch(/daily model token allowance is used up/);
  });
});

describe("passing model failures are retried (AGT-37)", () => {
  const err = (kind: string, code: string, status = 0) => Object.assign(new Error(code), { kind, detail: { code, status } });
  it("classifies failures", () => {
    for (const e of [err("timeout", "model_timeout", 504), err("model_error", "model_error", 502), err("network", ""), err("rate_limited", "rate_per_minute", 429)]) expect(transientModelFailure(e)).toBe(true);
    for (const e of [err("rate_limited", "daily_token_budget", 429), err("unavailable", "provider_billing_unavailable", 503), err("unavailable", "model_not_configured", 503), err("processing_not_approved", "processing_not_approved", 503), err("rejected", "args_invalid", 422), new Error("x")])
      expect(transientModelFailure(e)).toBe(false);
  });
  const fake = (fail: number, e = err("timeout", "model_timeout", 504)): Reasoner & { calls: number } => {
    const r = { name: "fake", calls: 0, async nextStep() { if (r.calls++ < fail) throw e; return { action: "final" as const, draft: "ok" }; }, async compose() { return { reply: "ok" }; } };
    return r;
  };
  it("tries again with backoff and reports each retry", async () => {
    const inner = fake(2), notes: number[] = [];
    const r = resilientReasoner(inner, { backoffMs: [1, 1], onRetry: (n) => notes.push(n.attempt) });
    await expect(r.nextStep({} as never)).resolves.toMatchObject({ action: "final" });
    expect(inner.calls).toBe(3);
    expect(notes).toEqual([2, 3]);
  });
  it("gives up after three tries, at once for a failure a person must fix, and when the deadline is near", async () => {
    const down = fake(9);
    await expect(resilientReasoner(down, { backoffMs: [1] }).nextStep({} as never)).rejects.toThrow("model_timeout");
    expect(down.calls).toBe(3);
    const billing = fake(9, err("unavailable", "provider_billing_unavailable", 503));
    await expect(resilientReasoner(billing, { backoffMs: [1] }).nextStep({} as never)).rejects.toThrow();
    expect(billing.calls).toBe(1);
    const late = fake(9);
    await expect(resilientReasoner(late, { backoffMs: [1], deadline: () => Date.now() + 500 }).nextStep({} as never)).rejects.toThrow();
    expect(late.calls).toBe(1);
  });
});

describe("the agent's brakes are the workspace Admin's settings (AGT-37)", () => {
  it("stores the daily token allowance and rounds without progress, validates them, and clears them back to the defaults", async () => {
    const s = await cell.identity.updateAdminSettings(T, OWNER, { agentTokensPerDay: 20_000_000, agentStallRounds: 4 });
    expect(s).toMatchObject({ agentTokensPerDay: 20_000_000, agentStallRounds: 4 });
    expect(await cell.identity.adminSettings(T)).toMatchObject({ agentTokensPerDay: 20_000_000, agentStallRounds: 4 });
    // another setting saved later leaves them as they are
    expect(await cell.identity.updateAdminSettings(T, OWNER, { llmClassifyEnabled: true })).toMatchObject({ agentTokensPerDay: 20_000_000, agentStallRounds: 4 });
    await expect(cell.identity.updateAdminSettings(T, OWNER, { agentTokensPerDay: 5 })).rejects.toThrow(/allowance/);
    await expect(cell.identity.updateAdminSettings(T, OWNER, { agentStallRounds: 0 })).rejects.toThrow(/rounds/);
    expect(await cell.identity.updateAdminSettings(T, OWNER, { agentTokensPerDay: null, agentStallRounds: null })).toMatchObject({ agentTokensPerDay: null, agentStallRounds: null });
  });
});

describe("the local development model's unusable answer is correctable (AGT-37)", () => {
  it("an invalid answer goes back to the model as a step; an unavailable model is retried", async () => {
    let n = 0;
    const local = { name: "Kuber/local-administration", async nextStep() {
      if (n++ === 0) throw Object.assign(new Error("Coding executor HTTP 422: the local development model's answer was not a valid tool call or final answer"), { kind: "rejected", detail: { status: 422, code: "malformed_output" } });
      return { action: "final" as const, draft: "Nothing to do." }; }, async compose() { return { reply: "Nothing to do." }; } };
    const copilot = new Copilot(cell, local, null, () => clock.value, new StubGovernance(cell));
    const a = await copilot.ask({ tenant: T, book: B, principal: OWNER }, "Tell me something interesting about my finances lately", [], { budget: "task" });
    expect(n).toBeGreaterThanOrEqual(2); // the repair, then (with the checker) more model calls
    expect(a.outcome).toBe("answered");
    expect(transientModelFailure(Object.assign(new Error("x"), { kind: "unavailable", detail: { status: 503, code: "local_reasoner_unavailable" } }))).toBe(true);
  });
});

describe("Development mode may use the workspace's model provider (AGT-37)", () => {
  it("uses the Docker-local model by default and the workspace's provider once its Admin allows it", async () => {
    let calls = 0;
    const provider = { name: "fake:provider", async nextStep() { calls++; return { action: "final" as const, draft: "The runtime is ready.", status: "complete" as const }; }, async compose() { return { reply: "The runtime is ready." }; } };
    const copilot = new Copilot(cell, null, null, () => clock.value, new StubGovernance(cell));
    copilot.useTenantReasoners(async () => provider);
    const ask = () => copilot.ask({ tenant: T, book: B, principal: OWNER }, "Check the development runtime", [], { mode: "administration" });
    await ask();
    expect(calls).toBe(0);
    await cell.identity.updateAdminSettings(T, OWNER, { developmentUsesProvider: true });
    expect((await cell.identity.adminSettings(T)).developmentUsesProvider).toBe(true);
    await ask();
    expect(calls).toBeGreaterThan(0);
    await cell.identity.updateAdminSettings(T, OWNER, { developmentUsesProvider: false });
  });
});
