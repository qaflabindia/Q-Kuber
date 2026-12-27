/**
 * ACTG WP1-2 (laksh approved, 27 Nov 2026): bank reconciliation status vs execute, and typed check outcomes. Pure: no
 * database, no model. The database-backed cases are in agent-finance-checks.test.ts.
 */
import { afterEach, describe, expect, it } from "vitest";
import { financeClass, namedPeriodEnd, outcome, retryable, ruleOutcomes, type CheckResult } from "../apps/core/src/agent/checker.ts";

afterEach(() => { delete process.env.KUBER_ACTG_BANKREC_INTENT; delete process.env.KUBER_ACTG_TYPED_CHECKS; });

describe("WP1: a question about bank reconciliations is a status read, an instruction is a reconciliation", () => {
  it("classifies the benchmark's bank-rec question as a status read", () => {
    expect(financeClass("What is the status of our bank reconciliations: which months are certified, and are there unmatched lines in the latest one?", []))
      .toEqual({ reconcile: false, reconcileStatus: true, close: false });
    expect(financeClass("Is the HDFC-OP bank account reconciled for September 2026?", [])).toMatchObject({ reconcile: false, reconcileStatus: true });
    expect(financeClass("Which bank statements are reconciled and certified?", [])).toMatchObject({ reconcileStatus: true });
  });
  it("keeps instructions to reconcile as reconciliations", () => {
    expect(financeClass("Reconcile bank account HDFC-OP for the statement of 2026-09-01 to 2026-09-30", [])).toEqual({ reconcile: true, reconcileStatus: false, close: false });
    expect(financeClass("Please reconcile the bank account for October", [])).toMatchObject({ reconcile: true, reconcileStatus: false });
    expect(financeClass("Can you reconcile the HDFC bank statement for September?", [])).toMatchObject({ reconcile: true, reconcileStatus: false });
    expect(financeClass("Prepare the bank reconciliation status report and certify it", [])).toMatchObject({ reconcile: true, reconcileStatus: false });
  });
  it("with KUBER_ACTG_BANKREC_INTENT=0 every bank reconciliation goal is a reconciliation, as before", () => {
    process.env.KUBER_ACTG_BANKREC_INTENT = "0";
    expect(financeClass("What is the status of our bank reconciliations?", [])).toEqual({ reconcile: true, reconcileStatus: false, close: false });
  });
  it("never takes today's date as a named period end", () => {
    expect(namedPeriodEnd("What is the status of our bank reconciliations?", [], "2026-11-27")).toBeNull();
    expect(namedPeriodEnd("Reconcile HDFC-OP for September 2026", [], "2026-11-27")).toBe("2026-09-30");
    expect(namedPeriodEnd("Reconcile HDFC-OP for 2027-01-31", [], "2026-11-27")).toBeNull();     // a future date is not a period end
  });
});

describe("WP2: only an actionable finding sends the task back to the agent", () => {
  const fail = (outcomes: CheckResult["outcomes"]): CheckResult => ({ verdict: "fail", by: "rules", findings: outcomes!.map((o) => o.text), outcomes });
  const missing = outcome("DATA_UNAVAILABLE", "bank_statement_coverage@1", "PERIOD_NOT_COVERED", false, "HDFC-OP: no imported statement covers 2026-11-27, so it is not reconciled.");
  const open = outcome("JUDGEMENT_REQUIRED", "rules.plan", "STEP_OPEN", true, 'Plan step 2 "Compare" is pending.');

  it("a missing statement alone ends the task; any actionable finding still allows a revision", () => {
    expect(retryable(fail([missing]))).toBe(false);
    expect(retryable(fail([missing, open]))).toBe(true);
    expect(retryable({ verdict: "pass", by: "rules", findings: [] })).toBe(false);
  });
  it("an untyped failed check (an older result) is retryable, as before", () => {
    expect(retryable({ verdict: "fail", by: "rules", findings: ["something"] })).toBe(true);
  });
  it("with KUBER_ACTG_TYPED_CHECKS=0 every failed check is retryable, as before", () => {
    process.env.KUBER_ACTG_TYPED_CHECKS = "0";
    expect(retryable(fail([missing]))).toBe(true);
  });
  it("types the rule checks: the checks' own failure is not the agent's to fix", () => {
    const typed = ruleOutcomes(["The agent reported that it is blocked.", "Some figures in the answer could not be traced to the books.", 'Plan step 1 "Read" is pending.',
      'Prepared plan "Budget" is discarded; prepare it again.', "The rule checks could not run: timeout"]);
    expect(typed.map((o) => [o.reasonCode, o.actionable])).toEqual([["AGENT_BLOCKED", true], ["UNGROUNDED_FIGURES", true], ["STEP_OPEN", true], ["PLAN_CHANGED", true], ["CHECK_FAILED", false]]);
    expect(typed.map((o) => o.text)).toEqual(["The agent reported that it is blocked.", "Some figures in the answer could not be traced to the books.", 'Plan step 1 "Read" is pending.',
      'Prepared plan "Budget" is discarded; prepare it again.', "The rule checks could not run: timeout"]);
  });
});

describe("WP3: failure signatures", () => {
  it("are the same for the same books, calls and failed rules, whatever the wording or order", async () => {
    const { evidenceKey, failureSignature, rulesKey } = await import("../apps/core/src/copilot/persistence.ts");
    const ev = evidenceKey(["b", "a", "a"], 7);
    expect(ev).toBe(evidenceKey(["a", "b"], 7));
    expect(ev).not.toBe(evidenceKey(["a", "b"], 8));                // the books changed
    expect(ev).not.toBe(evidenceKey(["a", "b", "c"], 7));           // a new call
    const one = [outcome("JUDGEMENT_REQUIRED", "model_check", "MODEL_FINDING", true, "Rent is missing."), outcome("JUDGEMENT_REQUIRED", "rules.plan", "STEP_OPEN", true, "Plan step 1 is pending.")];
    const reworded = [outcome("JUDGEMENT_REQUIRED", "rules.plan", "STEP_OPEN", true, "Step one is still open."), outcome("JUDGEMENT_REQUIRED", "model_check", "MODEL_FINDING", true, "The rent line is absent.")];
    expect(failureSignature("Goal ", ev, one)).toBe(failureSignature("Goal", ev, reworded));
    expect(failureSignature("Goal", ev, one)).not.toBe(failureSignature("Goal", ev, one.slice(0, 1)));
    expect(rulesKey(one)).toBe("model_check:MODEL_FINDING,rules.plan:STEP_OPEN");
  });
  it("a NO_PROGRESS check is never retried, even with typed checks off", async () => {
    const { noProgress } = await import("../apps/core/src/agent/checker.ts");
    const stopped = noProgress({ verdict: "fail", by: "rules", findings: ["x"], outcomes: [outcome("JUDGEMENT_REQUIRED", "rules", "OTHER", true, "x")] });
    expect(retryable(stopped)).toBe(false);
    process.env.KUBER_ACTG_TYPED_CHECKS = "0";
    expect(retryable(stopped)).toBe(false);
  });
});

describe("WP4: a reply cut off at its output limit is not retried unchanged", () => {
  it("treats output_truncated as final and other model errors as passing", async () => {
    const { transientModelFailure } = await import("../apps/core/src/copilot/resilient.ts");
    expect(transientModelFailure({ kind: "model_error", detail: { status: 502, code: "output_truncated" } })).toBe(false);
    expect(transientModelFailure({ kind: "model_error", detail: { status: 502, code: "model_error" } })).toBe(true);
  });
});

describe("WP5: retries follow ACTG's retry table", () => {
  const err = (kind: string, code: string, status = 0) => Object.assign(new Error(code), { kind, detail: { code, status } });
  it("spreads each wait by at most a quarter either way", async () => {
    const { jittered } = await import("../apps/core/src/copilot/resilient.ts");
    expect(jittered(4000, () => 0)).toBe(3000);
    expect(jittered(4000, () => 1)).toBe(5000);
    expect(jittered(4000, () => 0.5)).toBe(4000);
  });
  it("gives an answer that did not match the contract one repair, and a passing outage three tries", async () => {
    const { resilientReasoner } = await import("../apps/core/src/copilot/resilient.ts");
    const failing = (e: Error) => { const r = { name: "fake", calls: 0, async nextStep(): Promise<never> { r.calls++; throw e; }, async compose() { return { reply: "" }; } }; return r; };
    const format = failing(err("bad_response", "", 200));
    await expect(resilientReasoner(format, { backoffMs: [1] }).nextStep({} as never)).rejects.toThrow();
    expect(format.calls).toBe(2);
    const outage = failing(err("timeout", "model_timeout", 504));
    await expect(resilientReasoner(outage, { backoffMs: [1] }).nextStep({} as never)).rejects.toThrow();
    expect(outage.calls).toBe(3);
    for (const e of [err("invalid_request", "invalid_request", 422), err("unavailable", "auth_not_configured", 503), err("unavailable", "artifact_not_approved", 503), err("unauthorized", "tenant_required", 401)]) {
      const r = failing(e);
      await expect(resilientReasoner(r, { backoffMs: [1] }).nextStep({} as never)).rejects.toThrow();
      expect(r.calls).toBe(1);
    }
  });
  it("sends configuration failures to a person, saying who fixes what", async () => {
    const { needsPerson } = await import("../apps/core/src/copilot/index.ts");
    expect(needsPerson(err("invalid_request", "invalid_request", 422))).toMatch(/version or configuration mismatch/);
    expect(needsPerson(err("unavailable", "auth_not_configured", 503))).toMatch(/AGENT_MW_SECRET/);
    expect(needsPerson(err("unavailable", "artifact_not_approved", 503))).toMatch(/optimised program/);
    expect(needsPerson(err("model_error", "output_truncated", 502))).toBeUndefined();   // one fresh segment first (end-to-end in agent-collaboration)
  });
});

// ACTG follow-ups (laksh approved, 28 Nov 2026): projections from a tool, no failover on auth/billing, the checker prompt.
describe("follow-up: kuber_projection computes a projection that can be redone from what it prints", () => {
  const years = ["FY 2022-23", "FY 2023-24", "FY 2024-25", "FY 2025-26"];
  const yr = (rent: bigint, salaries: bigint, sales: bigint, odd: bigint) => [
    { label: "Expense: Rent", amount: rent, section: "expense" }, { label: "Expense: Salaries", amount: salaries, section: "expense" },
    { label: "Income: Sales", amount: sales, section: "income" }, { label: "Expense: One-off", amount: odd, section: "expense" }];
  // paise: rent 1,00,000 → 1,10,000 → 1,21,000 → 1,33,100 (10% a year); salaries flat then +20%.
  const rows = [yr(10_000_000n, 50_000_000n, 90_000_000n, 0n), yr(11_000_000n, 50_000_000n, 99_000_000n, 500_000n),
    yr(12_100_000n, 50_000_000n, 99_000_000n, 0n), yr(13_310_000n, 60_000_000n, 108_900_000n, 200_000n)];

  it("projects each line by the mean of its printed yearly rates and totals the shown amounts", async () => {
    const { projectLines } = await import("../apps/core/src/agent-tools.ts");
    const r = projectLines(years, rows, ["expense"], "mean");
    const rent = r.lines.find((l) => l.label === "Expense: Rent")!;
    expect(rent.growth).toEqual(["10.00%", "10.00%", "10.00%"]);
    expect(rent.average).toBe("10.00%");
    expect(rent.projected).toBe(14_641_000n);                       // ₹1,33,100 × 1.10 = ₹1,46,410
    const sal = r.lines.find((l) => l.label === "Expense: Salaries")!;
    expect(sal.growth).toEqual(["0.00%", "0.00%", "20.00%"]);
    expect(sal.average).toBe("6.67%");                              // (0 + 0 + 2000) / 3 = 666.67 hundredths → 6.67%
    expect(sal.projected).toBe(64_002_000n);                        // ₹6,00,000 × 1.0667 = ₹6,40,020
    const odd = r.lines.find((l) => l.label === "Expense: One-off")!;
    expect(odd).toMatchObject({ average: "n/a", flat: true, projected: 200_000n });   // an empty year: carried flat
    expect(r.lines.some((l) => l.section === "income")).toBe(false);
    expect(r.totals).toEqual([{ section: "expense", amounts: [60_000_000n, 61_500_000n, 62_100_000n, 73_510_000n], projected: 14_641_000n + 64_002_000n + 200_000n }]);
  });

  it("rounds projections to whole rupees and supports compound growth and both sections", async () => {
    const { projectLines } = await import("../apps/core/src/agent-tools.ts");
    const r = projectLines(years, rows, ["income", "expense"], "cagr");
    const sales = r.lines.find((l) => l.label === "Income: Sales")!;
    expect(sales.average).toBe("6.56%");                            // (1089000 / 900000)^(1/3) − 1 = 6.5602%
    expect(sales.projected).toBe(116_043_800n);                     // ₹10,89,000 × 1.0656 = ₹11,60,438.40 → ₹11,60,438
    expect(sales.projected! % 100n).toBe(0n);
    expect(r.totals.map((t) => t.section)).toEqual(["income", "expense"]);
  });
});

describe("follow-up: a rejected key or a billing refusal stops for a person, never fails over", () => {
  const err = (kind: string, code: string, status = 0) => Object.assign(new Error(code), { kind, detail: { code, status } });
  it("names the key problem and is not retried as transient", async () => {
    const { needsPerson } = await import("../apps/core/src/copilot/index.ts");
    const { transientModelFailure } = await import("../apps/core/src/copilot/resilient.ts");
    expect(needsPerson(err("unavailable", "provider_auth_failed", 503))).toMatch(/rejected the API key/);
    expect(transientModelFailure(err("unavailable", "provider_auth_failed", 503))).toBe(false);
    expect(transientModelFailure(err("unavailable", "provider_billing_unavailable", 503))).toBe(false);
    expect(transientModelFailure(err("unavailable", "checker_prompt_unavailable", 503))).toBe(false);
  });
});

describe("follow-up: a check call names the governed checker prompt; the text never travels", () => {
  const prompt = { id: "copilot.checker", version: "1.0.0", hash: "a".repeat(64), text: "You are Q-Kuber's checker." };
  const base = { turnId: "t", system: prompt, question: "brief", history: [], tools: [{ name: "kuber_accounts", description: "d", inputSchema: {} }], steps: [],
    context: { tenant: "t1", book: "company", today: "2026-11-28" }, remaining: 3 };
  const capture = () => {
    const seen: Record<string, unknown>[] = [];
    const mw = { name: "mw", nextStep: async (_ctx: unknown, input: Record<string, unknown>) => { seen.push(input);
      return { action: "final", draft: "PASS ok", meta: { program: "next_step", artifactId: null, artifactHash: null, model: "m", tokensIn: 1, tokensOut: 1, ms: 1,
        prompt: { id: "copilot.checker", version: "1.0.0", sha256: "a".repeat(64) } } }; }, compose: async () => { throw new Error("unused"); } };
    return { seen, mw };
  };
  it("sends id, version, hash, book and date on a check call, and reports the prompt back", async () => {
    const { bridgeReasoner } = await import("../apps/core/src/copilot/reasoner-bridge.ts");
    const { seen, mw } = capture();
    const r = await bridgeReasoner(mw as never).nextStep({ ...base, phase: "check", checkerPrompt: true } as never);
    expect(seen[0]!.checkerPrompt).toEqual({ id: "copilot.checker", version: "1.0.0", sha256: "a".repeat(64), book: "company", today: "2026-11-28" });
    expect(JSON.stringify(seen[0])).not.toContain("You are Q-Kuber's checker");
    expect(r.prompt).toEqual({ id: "copilot.checker", version: "1.0.0", sha256: "a".repeat(64) });
  });
  it("sends nothing on other phases or when the flag is off", async () => {
    const { bridgeReasoner } = await import("../apps/core/src/copilot/reasoner-bridge.ts");
    const { seen, mw } = capture();
    await bridgeReasoner(mw as never).nextStep({ ...base, phase: "step", checkerPrompt: true } as never);
    await bridgeReasoner(mw as never).nextStep({ ...base, phase: "check" } as never);
    expect(seen.map((s) => s.checkerPrompt)).toEqual([undefined, undefined]);
  });
});
