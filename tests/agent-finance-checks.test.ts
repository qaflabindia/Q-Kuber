/**
 * Phase 5 (AGT-24): the checker's finance done-checks. A reconciliation task cannot pass while the
 * bank and the books disagree or statement lines are left with no plan; a close cannot pass while the
 * trial balance disagrees or anything sits in suspense at the period end. Computed from the books,
 * never from the agent's answer. Deterministic: a scripted Reasoner, no model calls.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuid, type Line } from "@kuber/contracts";
import { Copilot, StubGovernance, type Cell, type ComposeRequest, type NextStep, type NextStepRequest, type Reasoner } from "@kuber/core";
import { financeChecks, financeClass, financeFindings, periodEndOf } from "../apps/core/src/agent/checker.ts";
import { startCell, enrol } from "./helpers.ts";

const T = "agentfin", B = "main", SU = "superuser:ravi", CTRL = "controller:asha", TREAS = "treasurer:meena";
const clock = { value: "2026-11-05" };
let cell: Cell, stop: () => Promise<void>;
const L = (accountId: string, rupees: number): Line => ({ accountId, amount: String(Math.round(rupees * 100)), dimensions: {} });
const journal = (date: string, narration: string, lines: Line[], voucherType = "journal") =>
  cell.gl.execute(T, B, { kind: "PostJournal", journalId: uuid(), txnDate: date, narration, voucherType, lines }, { principal: SU });
const who = { tenant: T, book: B };

class Scripted implements Reasoner {
  readonly name = "fake:scripted";
  constructor(private script: (req: NextStepRequest) => NextStep) {}
  async nextStep(req: NextStepRequest) { return this.script(req); }
  async compose(req: ComposeRequest) { return { reply: req.draft ?? "" }; }
}

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  await enrol(cell, T, [SU, CTRL, TREAS]);
  await cell.gl.openBook(T, B, T, "company", SU);
  await journal("2026-08-31", "Opening balance", [L("BANK", 10_000), L("OPENING", -10_000)], "opening");
  await cell.bank.registerAccount(T, B, TREAS, { bankAccountId: "HDFC-OP", glAccountId: "BANK", bankName: "HDFC Bank", accountNumber: "50100012345678", ifsc: "HDFC0001234", openingDate: "2026-09-01" });
  // The statement shows the opening ₹10,000 and one receipt the books do not have yet.
  await cell.bank.importStatement(T, B, TREAS, { bankAccountId: "HDFC-OP", periodFrom: "2026-09-01", periodTo: "2026-09-30", statementAccount: { accountNumber: "50100012345678", ifsc: "HDFC0001234" },
    csv: "Date,Narration,Ref,Withdrawal,Deposit,Balance\n2026-09-10,NEFT CR ORBIT 901,901,,2500.00,12500.00" });
  await cell.settle();
}, 120_000);
afterAll(async () => { await stop?.(); });

describe("which checks apply", () => {
  it("classifies reconciliation and close tasks and finds the period end", () => {
    expect(financeClass("Reconcile bank account HDFC-OP for the statement of 2026-09-01 to 2026-09-30", [])).toEqual({ reconcile: true, reconcileStatus: false, close: false });
    expect(financeClass("Get September 2026 ready to close", [])).toEqual({ reconcile: false, reconcileStatus: false, close: true });
    expect(financeClass("What did we spend on travel?", [{ tool: "kuber_close", ok: false }])).toEqual({ reconcile: false, reconcileStatus: false, close: false });
    expect(periodEndOf("Get September 2026 ready to close", [], "2026-11-05")).toBe("2026-09-30");
    expect(periodEndOf("statement of 2026-09-01 to 2026-09-30", [], "2026-11-05")).toBe("2026-09-30");
    expect(periodEndOf("close it", [{ tool: "kuber_close", args: { periodEnd: "2026-10-31" } }], "2026-11-05")).toBe("2026-10-31");
    expect(periodEndOf("anything", [], "2026-11-05")).toBe("2026-11-05");
  });
});

describe("reconciliation done-checks", () => {
  const goal = "Reconcile bank account HDFC-OP for the statement of 2026-09-01 to 2026-09-30 under POL-503.";
  it("a statement line not in the books fails the check unless a plan was prepared for it", async () => {
    const without = await financeChecks(cell, who, { goal, trace: [], cards: [], today: clock.value });
    expect(without).toEqual(["HDFC-OP: 1 statement line is not in the books and no plan was prepared for it."]);
    const withPlan = await financeChecks(cell, who, { goal, trace: [], cards: [{ kind: "write" } as never], today: clock.value });
    expect(withPlan).toEqual([]);
  });
  it("no statement covering the period end means it is not reconciled", async () => {
    const r = await financeChecks(cell, who, { goal: "Reconcile bank account HDFC-OP for the statement of 2026-10-01 to 2026-10-31", trace: [], cards: [], today: clock.value });
    expect(r).toEqual(["HDFC-OP: no imported statement covers 2026-10-31, so it is not reconciled."]);
  });
  it("blocks the queued task with the finding even when the agent says it is done", async () => {
    const rs = new Scripted((req) => req.system.id === "copilot.checker" ? { action: "final", draft: "PASS" } : { action: "final", draft: "All reconciled, no differences.", status: "complete" } as NextStep);
    const r = await new Copilot(cell, rs, null, () => clock.value, new StubGovernance(cell)).ask({ tenant: T, book: B, principal: CTRL }, goal, [], { mode: "finance", budget: "task" });
    expect(r.check).toMatchObject({ verdict: "fail" });
    expect(r.check!.findings).toContain("HDFC-OP: 1 statement line is not in the books and no plan was prepared for it.");
    expect(r.reply).toMatch(/The independent check did not pass/);
  });
});

describe("ACTG WP1-2: bank reconciliation status vs execute, typed (27 Nov 2026)", () => {
  const status = "What is the status of our bank reconciliations: which months are certified, and are there unmatched lines in the latest one?";
  it("a status question gets no done-checks, only how far the statements go", async () => {
    const r = await financeFindings(cell, who, { goal: status, trace: [], cards: [], today: clock.value });
    expect(r.outcomes).toEqual([]);
    expect(r.limitations).toEqual(["HDFC-OP: bank statements are imported up to 2026-09-30 and no reconciliation is certified; nothing after 2026-09-30 can be reconciled until later statements are imported."]);
  });
  it("a reconciliation that names no period is checked at the latest statement, not today", async () => {
    const r = await financeFindings(cell, who, { goal: "Reconcile bank account HDFC-OP", trace: [], cards: [], today: clock.value });
    expect(r.outcomes.map((o) => [o.reasonCode, o.actionable])).toEqual([["NO_PLAN_FOR_LINES", true]]);
    expect(r.outcomes[0]!.text).toBe("HDFC-OP: 1 statement line is not in the books and no plan was prepared for it.");
  });
  it("a period with no statement is data the agent cannot get: not actionable", async () => {
    const r = await financeFindings(cell, who, { goal: "Reconcile bank account HDFC-OP for the statement of 2026-10-01 to 2026-10-31", trace: [], cards: [], today: clock.value });
    expect(r.outcomes).toMatchObject([{ status: "DATA_UNAVAILABLE", reasonCode: "PERIOD_NOT_COVERED", actionable: false }]);
  });
  it("with KUBER_ACTG_BANKREC_INTENT=0 the status question is held to today, as before", async () => {
    process.env.KUBER_ACTG_BANKREC_INTENT = "0";
    try { expect(await financeChecks(cell, who, { goal: status, trace: [], cards: [], today: clock.value })).toEqual(["HDFC-OP: no imported statement covers 2026-11-05, so it is not reconciled."]); }
    finally { delete process.env.KUBER_ACTG_BANKREC_INTENT; }
  });
  it("end to end: the status task passes with the limitation stated; a missing statement blocks without another round", async () => {
    const rs = new Scripted((req) => req.system.id === "copilot.checker" ? { action: "final", draft: "PASS" } : { action: "final", draft: "No reconciliation is certified yet, and one statement line is unmatched.", status: "complete" } as NextStep);
    const copilot = new Copilot(cell, rs, null, () => clock.value, new StubGovernance(cell));
    const ok = await copilot.ask({ tenant: T, book: B, principal: CTRL }, status, [], { mode: "finance", budget: "task" });
    expect(ok.check).toMatchObject({ verdict: "pass", limitations: [expect.stringContaining("imported up to 2026-09-30")] });
    expect(ok.reply).toMatch(/What this does not cover:/);
    expect(ok.continuation).toBeUndefined();
    const blocked = await copilot.ask({ tenant: T, book: B, principal: CTRL }, "Reconcile bank account HDFC-OP for the statement of 2026-10-01 to 2026-10-31", [], { mode: "finance", budget: "task" });
    expect(blocked.check).toMatchObject({ verdict: "fail", outcomes: [expect.objectContaining({ reasonCode: "PERIOD_NOT_COVERED", actionable: false })] });
    expect(blocked.continuation).toBeUndefined();
  });
});

describe("ACTG gate G1: the benchmark's bank-rec task ends in one round, checked once (28 Nov 2026)", () => {
  it("statements end before today: one round, one model check, no revision, the limitation stated", async () => {
    const phases: string[] = [];
    const rs = new Scripted((req) => { phases.push(req.system.id === "copilot.checker" ? "check" : req.phase ?? "step");
      return req.system.id === "copilot.checker" ? { action: "final", draft: "PASS" } : { action: "final", draft: "No reconciliation is certified yet, and one statement line is unmatched.", status: "complete" } as NextStep; });
    const goal = "What is the status of our bank reconciliations: which months are certified, and are there unmatched lines in the latest one?";
    const r = await new Copilot(cell, rs, null, () => clock.value, new StubGovernance(cell)).ask({ tenant: T, book: B, principal: CTRL }, goal, [], { mode: "finance", budget: "task" });
    expect(phases.filter((p) => p === "check")).toHaveLength(1);
    expect(phases).not.toContain("revise");
    expect(r.check).toMatchObject({ verdict: "pass" });
    expect(r.check!.limitations!.join(" ")).toMatch(/imported up to 2026-09-30/);
    expect(r.continuation).toBeUndefined();                       // the Orchestrator settles it after this round
  });
});

describe("close done-checks", () => {
  const B2 = "nobank", who2 = { tenant: T, book: B2 };
  const j2 = (date: string, narration: string, lines: Line[], voucherType = "journal") =>
    cell.gl.execute(T, B2, { kind: "PostJournal", journalId: uuid(), txnDate: date, narration, voucherType, lines }, { principal: SU });
  it("passes with an agreeing trial balance and clear suspense; an item in suspense at the period end fails it, a later one does not", async () => {
    await cell.gl.openBook(T, B2, T, "company", SU);
    await j2("2026-08-31", "Opening balance", [L("BANK", 5_000), L("OPENING", -5_000)], "opening");
    await cell.settle();
    expect(await financeChecks(cell, who2, { goal: "Get September 2026 ready to close for this book.", trace: [], cards: [], today: clock.value })).toEqual([]);
    await j2("2026-09-20", "Unknown deposit", [L("BANK", 700), L("SUSPENSE", -700)], "receipt");
    await j2("2026-10-12", "Unknown October deposit", [L("BANK", 300), L("SUSPENSE", -300)], "receipt");
    await cell.settle();
    expect(await financeChecks(cell, who2, { goal: "Get September 2026 ready to close for this book.", trace: [], cards: [], today: clock.value }))
      .toEqual(["1 item totalling ₹700 sits in suspense at 2026-09-30; clear it before the close."]);
    expect(await financeChecks(cell, who2, { goal: "Get August 2026 ready to close", trace: [], cards: [], today: clock.value })).toEqual([]);
    // A kuber_close argument names the period even when the goal does not.
    expect(await financeChecks(cell, who2, { goal: "Close the books", trace: [{ tool: "kuber_close", ok: true, args: { periodEnd: "2026-10-31" } }], cards: [], today: clock.value }))
      .toEqual(["2 items totalling ₹1000 sit in suspense at 2026-10-31; clear them before the close."]);
  });
  it("a close also needs every registered bank account reconciled at the period end", async () => {
    const r = await financeChecks(cell, who, { goal: "Get September 2026 ready to close for this book.", trace: [], cards: [], today: clock.value });
    expect(r).toEqual(["HDFC-OP: 1 statement line is not in the books and no plan was prepared for it."]);
    expect(await financeChecks(cell, who, { goal: "Get October 2026 ready to close", trace: [], cards: [], today: clock.value })).toEqual(["HDFC-OP: no imported statement covers 2026-10-31, so it is not reconciled."]);
  });
});
