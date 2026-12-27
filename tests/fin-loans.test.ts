/**
 * FIN-CASH-06 borrowings: lender contract (limit, dates, rate and resets, day count, repayment pattern, security,
 * covenants), drawdowns, interest accrued separately from principal, repayments, upfront fees, current maturities and
 * covenant tests on their contractual definitions; a breach opens an action owned by the covenant's owner.
 *
 *   HDFC term loan ₹12,00,000 at 12% (ACT/365), 24 monthly EMIs from 1 May 2026, drawn in full on 1 April 2026
 *   EMI on ₹12,00,000 at 1% a month for 24 months: ₹56,488.17; first instalment ₹12,000.00 interest, ₹44,488.17 principal
 *   April interest: ₹12,00,000 × 12% × 30 / 365 = ₹11,835.62
 *   May interest after the repayment, with a reset to 13% from 15 May:
 *     ₹11,55,511.83 × (12% × 14 + 13% × 17) / 365 = ₹12,314.91
 *   ₹12,000 upfront fee by the effective interest method (rates solved from the cash flows with and without the fee):
 *     April ₹842.15 (straight-line would give ₹457.89); through May ₹1,704.96 after the repayment and the reset
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuid, type Line } from "@kuber/contracts";
import type { Cell } from "@kuber/core";
import { currentPortion, schedule, unamortisedFees } from "@kuber/loans";
import { enrol, startCell } from "./helpers.ts";

const T = "loans", B = "co1";
const SU = "superuser:ravi", CTRL = "controller:asha", TREAS = "treasurer:tara", AUD = "auditor:ana";
const clock = { value: "2026-10-31" };
let cell: Cell, stop: () => Promise<void>;
const R = (rupees: number) => BigInt(Math.round(rupees * 100)).toString();
const failing = (p: { checks: { label: string; ok: boolean; blocking: boolean }[] }) => p.checks.filter((c) => !c.ok && c.blocking).map((c) => c.label);
const plan = (op: string, input: unknown, preparer = TREAS) => cell.ops.plan(T, B, preparer, op, input);
async function planCommit(op: string, input: unknown, preparer = TREAS, approver = SU) {
  const p = await plan(op, input, preparer);
  expect(p.blocked, JSON.stringify(p.checks.filter((c) => !c.ok))).toBe(false);
  expect((await cell.ops.commit(T, p.planId, approver, p.hash)).status).toBe("committed");
  await cell.settle();
  return p;
}
const view = (from = "2026-04-01", to = "2026-10-31") => cell.loans.view(T, B, AUD, from, to);
const hdfc = async () => (await view()).loans.find((l) => l.lender === "HDFC Bank")!;
let LOAN = "";

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  await enrol(cell, T, [SU, CTRL, TREAS, AUD]);
  // These requirements test the second-approver control, which a workspace switches on (off by default since 28 Nov 2026).
  await cell.identity.setSettings(T, SU, { soloOwner: false, sodLimitPaise: null, requireSecondApprover: true });
  await cell.gl.openBook(T, B, T, "company", SU, { framework: "Ind AS" });
  const line = (accountId: string, amount: string): Line => ({ accountId, amount, dimensions: {} });
  await cell.gl.execute(T, B, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-04-01", narration: "Capital", voucherType: "journal",
    lines: [line("BANK", R(5_000_000)), line("CAPITAL", `-${R(5_000_000)}`)] }, { principal: SU });
  const l = await cell.loans.setLoan(T, B, TREAS, { lender: "HDFC Bank", partyId: null, kind: "term_loan", reference: "TL/2026/01", sanctionDate: "2026-03-25", maturityDate: "2028-04-30",
    limit: R(1_200_000), rate: { type: "floating", annual: "12", benchmark: "1-year MCLR", spread: "3.25" }, dayCount: "ACT/365",
    repayment: { method: "emi", instalments: 24, everyMonths: 1, firstDue: "2026-05-01" }, security: "Hypothecation of plant and machinery", closedOn: null,
    covenants: [
      { name: "Minimum DSCR", metric: "dscr", comparator: "gte", threshold: "1.25", everyMonths: 3, firstTest: "2026-09-30", cureDays: 30, owner: CTRL, definition: "clause 14.2 of the facility agreement" },
      { name: "Maximum debt to equity", metric: "debt_equity", comparator: "lte", threshold: "2", everyMonths: 3, firstTest: "2026-09-30", cureDays: 30, owner: CTRL, definition: null },
    ] });
  LOAN = l.loanId;
  await cell.settle();
}, 120_000);
afterAll(async () => { await stop?.(); });

describe("FIN-CASH-06 borrowings", () => {
  it("FIN-CASH-06 the contract is kept with its covenants; a bad contract or a system owner is refused", async () => {
    const l = await hdfc();
    expect(l).toMatchObject({ kind: "term_loan", limit: R(1_200_000), dayCount: "ACT/365", security: "Hypothecation of plant and machinery", rateNow: "12" });
    expect(l.covenants.map((c) => c.metric)).toEqual(["dscr", "debt_equity"]);
    await expect(cell.loans.setLoan(T, B, TREAS, { lender: "Bad", partyId: null, kind: "term_loan", reference: null, sanctionDate: "2026-04-01", maturityDate: "2026-12-31", limit: R(100),
      rate: { type: "fixed", annual: "10", benchmark: null, spread: null }, dayCount: "ACT/365", repayment: { method: "emi", instalments: 24, everyMonths: 1, firstDue: "2026-05-01" },
      security: null, closedOn: null, covenants: [] })).rejects.toThrow(/last instalment/);
    await expect(cell.loans.setLoan(T, B, TREAS, { lender: "Bad", partyId: null, kind: "term_loan", reference: null, sanctionDate: "2026-04-01", maturityDate: "2026-12-31", limit: R(100),
      rate: { type: "fixed", annual: "10", benchmark: null, spread: null }, dayCount: "ACT/365", repayment: { method: "bullet", instalments: 1, everyMonths: 1, firstDue: "2026-12-31" },
      security: null, closedOn: null, covenants: [{ name: "x cover", metric: "interest_cover", comparator: "gte", threshold: "2", everyMonths: 3, firstTest: "2026-06-30", cureDays: 30, owner: "agent:bot", definition: null }] }))
      .rejects.toThrow(/a person owns the action/);
    await expect(cell.loans.setLoan(T, B, AUD, { ...l, covenants: l.covenants })).rejects.toThrow();
  });

  it("FIN-CASH-06 the EMI schedule: equal instalments, interest on the opening balance, the last one clearing the loan", () => {
    const rows = schedule({ rate: { type: "fixed", annual: "12", benchmark: null, spread: null }, maturityDate: "2028-04-30", repayment: { method: "emi", instalments: 24, everyMonths: 1, firstDue: "2026-05-01" } },
      [], BigInt(R(1_200_000)), "2026-04-01");
    expect(rows).toHaveLength(24);
    expect(rows[0]).toMatchObject({ due: "2026-05-01", interest: R(12_000), principal: R(44_488.17), payment: R(56_488.17) });
    expect(rows.reduce((t, r) => t + BigInt(r.principal), 0n)).toBe(BigInt(R(1_200_000)));
    expect(rows.at(-1)!.closing).toBe("0");
    expect(rows.slice(0, -1).every((r) => r.payment === R(56_488.17))).toBe(true);
  });

  it("FIN-CASH-06 a drawdown is checked against the limit, and approved by someone other than its preparer", async () => {
    const over = await plan("draw_loan", { loanId: LOAN, amount: "1200000.01", date: "2026-04-01", bankAccountId: "BANK" });
    expect(failing(over)).toContain("Within the sanctioned limit");
    const p = await plan("draw_loan", { loanId: LOAN, amount: "1200000", date: "2026-04-01", bankAccountId: "BANK" });
    await expect(cell.ops.commit(T, p.planId, TREAS, p.hash)).rejects.toThrow();
    // A treasurer approves a loan operation someone else prepared.
    const q = await plan("draw_loan", { loanId: LOAN, amount: "1200000", date: "2026-04-01", bankAccountId: "BANK" }, CTRL);
    expect((await cell.ops.commit(T, q.planId, TREAS, q.hash)).status).toBe("committed");
    await cell.settle();
    expect((await hdfc()).rollForward).toMatchObject({ drawdowns: R(1_200_000), closing: R(1_200_000), ties: true });
    expect(failing(await plan("draw_loan", { loanId: LOAN, amount: "1", date: "2026-04-02", bankAccountId: "BANK" }))).toContain("Within the sanctioned limit");
  });

  it("FIN-CASH-06 an upfront fee is unamortised in full on the drawdown date and nothing is left at the last instalment (effective interest)", () => {
    const loan = { rate: { type: "fixed" as const, annual: "12", benchmark: null, spread: null }, maturityDate: "2028-04-30", repayment: { method: "emi" as const, instalments: 24, everyMonths: 1, firstDue: "2026-05-01" } };
    const P = BigInt(R(1_200_000)), fee = [{ date: "2026-04-01", amount: -BigInt(R(12_000)) }];
    const future = schedule(loan, [], P, "2026-04-01").map((x) => ({ date: x.due, amount: -BigInt(x.payment) }));
    expect(unamortisedFees([{ date: "2026-04-01", amount: P }], fee, future, "2026-04-01")).toBe(BigInt(R(12_000)));
    expect(unamortisedFees([{ date: "2026-04-01", amount: P }, ...future], fee, [], "2028-04-01")).toBe(0n);
  });

  it("FIN-CASH-06 interest is accrued on each day's principal by the day count, apart from principal; an upfront fee is spread over the loan's life", async () => {
    await planCommit("pay_loan_fee", { loanId: LOAN, amount: "12000", date: "2026-04-01", bankAccountId: "BANK" });
    const p = await planCommit("accrue_loan_interest", { loanId: LOAN, through: "2026-04-30" });
    expect(p.sections?.[0]?.rows?.[0]?.[2]).toBe("₹11,835.62");
    const rf = (await hdfc()).rollForward;
    expect(rf).toMatchObject({ interestAccrued: R(11_835.62), interestOutstanding: R(11_835.62), closing: R(1_200_000) });
    expect(rf.feesAmortised).toBe(R(842.15));                                  // effective interest, not straight-line (₹457.89)
    expect(BigInt(rf.feesAmortised) + BigInt(rf.unamortisedFees)).toBe(BigInt(R(12_000)));
    // Accruing again for the same days finds nothing.
    expect(failing(await plan("accrue_loan_interest", { loanId: LOAN, through: "2026-04-30" }))).toContain("Interest to accrue");
  });

  it("FIN-CASH-06 a repayment splits the instalment's principal from the interest accrued; opening plus drawdowns less repayments equals closing", async () => {
    expect(failing(await plan("repay_loan", { loanId: LOAN, date: "2026-05-01", principal: "1200000.01", bankAccountId: "BANK" }))).toContain("Not more principal than is outstanding");
    const p = await planCommit("repay_loan", { loanId: LOAN, date: "2026-05-01", bankAccountId: "BANK" });
    expect(p.title).toBe("Repay ₹44,488.17 principal and ₹11,835.62 interest to HDFC Bank");
    const rf = (await hdfc()).rollForward;
    expect(rf).toMatchObject({ opening: "0", drawdowns: R(1_200_000), repayments: R(44_488.17), closing: R(1_155_511.83), ties: true, interestPaid: R(11_835.62), interestOutstanding: "0" });
    const may = (await view("2026-05-01", "2026-05-31")).loans[0]!.rollForward;
    expect(may).toMatchObject({ opening: R(1_200_000), drawdowns: "0", repayments: R(44_488.17), closing: R(1_155_511.83), ties: true });
  });

  it("FIN-CASH-06 a rate reset applies from its date; a reset into days already accrued is refused", async () => {
    await cell.loans.resetRate(T, B, TREAS, { loanId: LOAN, from: "2026-05-15", annual: "13", reason: "MCLR reset letter of 10 May" });
    const p = await planCommit("accrue_loan_interest", { through: "2026-05-31" });
    expect(p.sections?.[0]?.rows?.[0]?.[2]).toBe("₹12,314.91");
    await expect(cell.loans.resetRate(T, B, TREAS, { loanId: LOAN, from: "2026-05-20", annual: "14", reason: "late notice" })).rejects.toThrow(/already accrued through 2026-05-31/);
    expect((await hdfc()).rateNow).toBe("13");
    expect((await hdfc()).rollForward.feesAmortised).toBe(R(1_704.96));        // re-solved after the repayment and the reset
  });

  it("FIN-CASH-06 principal due within twelve months is moved to current maturities; the total does not change", async () => {
    await planCommit("reclassify_current_maturities", { asOf: "2026-10-31" });
    const l = await hdfc(), out = BigInt(l.rollForward.closing);
    const st = await cell.loans.state(T, B);
    const due = currentPortion(schedule(st.loans.get(LOAN)!, st.resets.get(LOAN) ?? [], out, "2026-10-31"), "2026-10-31");
    expect(BigInt(l.rollForward.current)).toBe(due);
    expect(due).toBeGreaterThan(0n);
    expect(BigInt(l.rollForward.current) + BigInt(l.rollForward.nonCurrent)).toBe(out);
    expect(failing(await plan("reclassify_current_maturities", { asOf: "2026-10-31" }))).toContain("Something to reclassify");
  });

  it("FIN-CASH-06 covenants are tested on their definitions with headroom; a breach opens an action owned by the covenant's owner", async () => {
    const p = await plan("test_covenants", { asOf: "2026-10-31" });
    expect(p.checks.find((c) => c.label === "Every covenant met")).toMatchObject({ ok: false, blocking: false });
    expect(p.blocked).toBe(false);
    expect((await cell.ops.commit(T, p.planId, SU, p.hash)).status).toBe("committed");
    await cell.settle();
    const l = await hdfc(), v = await view();
    const dscr = l.tests.find((t) => t.covenantId === l.covenants[0]!.covenantId)!, de = l.tests.find((t) => t.covenantId === l.covenants[1]!.covenantId)!;
    expect(dscr).toMatchObject({ testDate: "2026-09-30", met: false, threshold: "1.25" });     // no profit: the loan's own interest is the only cost
    expect(de).toMatchObject({ testDate: "2026-09-30", met: true });
    expect(Number(de.headroom)).toBeGreaterThan(1.5);
    const a = v.actions.find((x) => x.covenantId === l.covenants[0]!.covenantId)!;
    expect(a).toMatchObject({ owner: CTRL, due: "2026-10-30", status: "open", overdue: true, testDate: "2026-09-30" });
    expect(l.testsDue).toEqual([]);
    expect(failing(await plan("test_covenants", { asOf: "2026-10-31" }))).toContain("Covenant tests due");
    await cell.loans.resolveAction(T, B, TREAS, { actionId: a.actionId, status: "waived", note: "HDFC waiver letter of 20 October" });
    expect((await view()).actions.find((x) => x.actionId === a.actionId)).toMatchObject({ status: "waived", overdue: false });
  });

  it("FIN-CASH-06 the borrowings reach the statements: non-current, current maturities and finance costs", async () => {
    const tb = new Map<string, bigint>();
    for (const j of (await cell.gl.state(T, B)).journals.values()) for (const x of j.lines) tb.set(x.accountId, (tb.get(x.accountId) ?? 0n) + BigInt(x.amount));
    const l = await hdfc();
    expect(-(tb.get("TERMLOANS") ?? 0n) - (tb.get("LOANCURR") ?? 0n)).toBe(BigInt(l.rollForward.closing));
    expect(tb.get("LOANCOST")).toBe(BigInt(R(11_835.62)) + BigInt(R(12_314.91)) + BigInt(l.rollForward.feesAmortised));
  });
});
