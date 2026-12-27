/**
 * Finance requirements for GST and TDS (CFO gate G2). Each test is named by the requirement it proves:
 *   FIN-TAX-01  every rate and threshold is a versioned, reviewed rule with an effective period; a boundary date takes
 *               the version in force; with no approved rule nothing is computed and a review case is raised
 *   FIN-TAX-02  GSTR-2B reconciliation with an explicit status per invoice (matched, mismatch, missing either side,
 *               timing, duplicate, ineligible); totals bridge to the GL; r.37 reversal and re-availment
 *   FIN-TAX-03  TDS at credit or payment, whichever is first, never twice; thresholds with catch-up; no-PAN and
 *               certificate rates; deposits with challans and late interest; the register by month and section
 *   FIN-TAX-04  returns prepared from the books are not filed until acknowledged; reviewer differs from preparer; a
 *               rejection stays unfiled with a case; an amendment shows its delta; changed books stop a submission
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuid, type Line } from "@kuber/contracts";
import type { Cell } from "@kuber/core";
import { enrol, startCell } from "./helpers.ts";

const T = "taxes";
const SU = "superuser:ravi", CTRL = "controller:asha", TREAS = "treasurer:meena", STAFF = "staff:pia";
const clock = { value: "2026-10-31" };
let cell: Cell, stop: () => Promise<void>;

const L = (accountId: string, amount: bigint, extra: Partial<Line> = {}): Line => ({ accountId, amount: amount.toString(), dimensions: {}, ...extra });
const R = (rupees: number) => BigInt(Math.round(rupees * 100));
async function journal(book: string, txnDate: string, narration: string, lines: Line[], voucherType = "journal") {
  const journalId = uuid();
  await cell.gl.execute(T, book, { kind: "PostJournal", journalId, txnDate, narration, voucherType, lines }, { principal: SU });
  return journalId;
}
/** A supplier bill: expense plus 18% GST input (or `tax` rupees), credited to the supplier with its document number. */
const bill = (book: string, party: string, date: string, doc: string, base: number, tax = base * 0.18) => journal(book, date, `Bill ${doc} from ${party}`,
  [L("BIZEXP", R(base)), L("GSTIN", R(tax)), L("CREDITORS", -R(base + tax), { partyId: party, dimensions: { doc } })], "purchase");
const itemOf = (journalId: string, party: string) => `${journalId}:CREDITORS:${party}`;

async function plan(book: string, op: string, input: unknown, preparer = STAFF) { return cell.ops.plan(T, book, preparer, op, input); }
async function planCommit(book: string, op: string, input: unknown, approver = CTRL, preparer = STAFF) {
  const p = await plan(book, op, input, preparer);
  expect(p.blocked, JSON.stringify(p.checks.filter((c) => !c.ok))).toBe(false);
  const r = await cell.ops.commit(T, p.planId, approver, p.hash);
  expect(r.status).toBe("committed");
  await cell.settle();
  return p;
}
const amt = (p: { data?: unknown }) => (p.data as { amount?: string } | undefined)?.amount;
const failing = (p: { checks: { label: string; ok: boolean; blocking: boolean }[] }) => p.checks.filter((c) => !c.ok && c.blocking).map((c) => c.label);
const GSTIN = (n: number) => `29ABCDE${String(1000 + n)}F1Z5`;
async function party(id: string, kind: "vendor" | "customer", tax: { pan?: string; gstin?: string } = {}) {
  await cell.parties.register(T, STAFF, { partyId: id, entityId: T, kind, name: `Party ${id}`, effectiveFrom: "2026-04-01",
    taxStatus: { gstRegistered: !!tax.gstin, ...tax } });
}
const tdsOf = async (book: string) => cell.tax.tdsRegister(T, book, CTRL);

beforeAll(async () => {
  const f = await startCell(clock);
  cell = f.cell; stop = f.stop;
  await enrol(cell, T, [SU, CTRL, TREAS, STAFF]);
  for (const b of ["tx1", "tx2"]) {
    await cell.gl.openBook(T, b, T, "company", SU, { framework: "Ind AS" });
    await journal(b, "2026-04-01", "Opening bank", [L("BANK", R(5_000_000)), L("OPENING", -R(5_000_000))], "opening");
  }
  await party("V-CON", "vendor", { pan: "AAACC1234A", gstin: GSTIN(1) });
  await party("V-NOPAN", "vendor", { gstin: GSTIN(2) });
  await party("V-PRO", "vendor", { pan: "AAACP1234B", gstin: GSTIN(3) });
  await party("V-CERT", "vendor", { pan: "AAACQ1234C" });
  await party("V-ITC", "vendor", { pan: "AAACR1234D", gstin: GSTIN(4) });
  await party("S-ONE", "vendor", { pan: "AAACS1234E", gstin: GSTIN(5) });
  await party("S-TWO", "vendor", { pan: "AAACT1234F", gstin: GSTIN(6) });
  await party("S-THREE", "vendor", { pan: "AAACU1234G", gstin: GSTIN(7) });
  await party("C-ONE", "customer", { gstin: GSTIN(8) });
  await cell.settle();
}, 120_000);
afterAll(async () => { await stop?.(); });

// ====================================================================== FIN-TAX-01
describe("FIN-TAX-01 the rule register", () => {
  it("FIN-TAX-01 with no approved rule, TDS is not computed: the plan is blocked and a review case is raised", async () => {
    const b = await bill("tx1", "V-CON", "2026-05-10", "CON/01", 40_000);
    await cell.settle();
    const p = await plan("tx1", "deduct_tds", { section: "194C", itemId: itemOf(b, "V-CON") });
    expect(p.blocked).toBe(true);
    const check = p.checks.find((c) => /approved TDS rule 194C/.test(c.label))!;
    expect(check.ok).toBe(false);
    const v = await cell.tax.view(T, "tx1", CTRL);
    const c = v.cases.find((x) => x.kind === "no_rule" && x.ref.startsWith("tds:194C"))!;
    expect(c).toMatchObject({ status: "open" });
    expect(check.detail).toContain(c.caseId);
    // Asking again does not open a second case.
    await plan("tx1", "deduct_tds", { section: "194C", itemId: itemOf(b, "V-CON") });
    expect((await cell.tax.view(T, "tx1", CTRL)).cases.filter((x) => x.ref === c.ref)).toHaveLength(1);
  });

  it("FIN-TAX-01 a rule needs a reviewer other than the person who entered it", async () => {
    const proposed = await cell.tax.proposeStarters(T, STAFF);
    expect(proposed.length).toBeGreaterThanOrEqual(6);
    expect(proposed.every((r) => r.status === "proposed" && r.source.length > 5)).toBe(true);
    const c194 = proposed.find((r) => r.code === "194C")!;
    await expect(cell.tax.approveRule(T, STAFF, c194.ruleId, c194.version)).rejects.toThrow(/may not tax.approve/);
    await expect(cell.tax.approveRule(T, TREAS, c194.ruleId, c194.version)).rejects.toThrow(/may not tax.approve/);
    for (const r of proposed) expect((await cell.tax.approveRule(T, CTRL, r.ruleId, r.version)).status).toBe("approved");
    expect(await cell.tax.proposeStarters(T, STAFF)).toEqual([]);   // already there
  });

  it("FIN-TAX-01 a date on the boundary takes the version in force on that date", async () => {
    const base = { kind: "tds" as const, code: "194H", title: "Commission or brokerage", rateNoPanBp: 2000, thresholdSingle: null, thresholdYear: "2000000",
      trigger: "earlier_of_credit_or_payment" as const, depositDay: 7, source: "Income-tax Act 1961 s.194H", notes: null };
    const v1 = await cell.tax.proposeRule(T, STAFF, { ...base, rateBp: 500, effectiveFrom: "2020-04-01", effectiveTo: "2024-09-30" });
    const v2 = await cell.tax.proposeRule(T, CTRL, { ...base, rateBp: 200, effectiveFrom: "2024-10-01", effectiveTo: null });
    expect(v2.version).toBe(v1.version + 1);
    expect(await cell.tax.ruleOn(T, "tds", "194H", "2024-10-01")).toBeNull();   // proposed is not in force
    await cell.tax.approveRule(T, CTRL, v1.ruleId, v1.version);
    await expect(cell.tax.approveRule(T, CTRL, v2.ruleId, v2.version)).rejects.toThrow(/another person reviews it against its source/);
    await cell.tax.approveRule(T, SU, v2.ruleId, v2.version);
    expect((await cell.tax.ruleOn(T, "tds", "194H", "2024-09-30"))?.rateBp).toBe(500);
    expect((await cell.tax.ruleOn(T, "tds", "194H", "2024-10-01"))?.rateBp).toBe(200);
    expect(await cell.tax.ruleOn(T, "tds", "194H", "2020-03-31")).toBeNull();
    await expect(cell.tax.proposeRule(T, STAFF, { ...base, rateBp: 300, effectiveFrom: "2024-10-01", effectiveTo: null })).rejects.toThrow(/already has an approved version/);
    await expect(cell.tax.proposeRule(T, STAFF, { ...base, rateBp: 300, effectiveFrom: "2025-10-01", effectiveTo: "2025-01-01" })).rejects.toThrow(/ends on or after/);
  });
});

// ====================================================================== FIN-TAX-03
describe("FIN-TAX-03 TDS deduction, deposit and register", () => {
  const B = "tx1";
  let first: string, b1: string, b2: string, b3: string, nopan: string;

  it("FIN-TAX-03 bills within the thresholds are not taxed; crossing the year's threshold catches up the earlier bills", async () => {
    // The bill from the FIN-TAX-01 test (₹40,000, May) is above ₹30,000 on its own: it is the first deduction.
    first = [...(await cell.gl.state(T, B)).journals].find(([, j]) => j.narration.includes("CON/01"))![0];
    const p0 = await planCommit(B, "deduct_tds", { section: "194C", itemId: itemOf(first, "V-CON") });
    expect(amt(p0)).toBe(R(800).toString());

    b1 = await bill(B, "V-CON", "2026-06-05", "CON/02", 20_000);
    b2 = await bill(B, "V-CON", "2026-07-05", "CON/03", 25_000);
    await cell.settle();
    const small = await plan(B, "deduct_tds", { section: "194C", itemId: itemOf(b1, "V-CON") });
    expect(small.blocked).toBe(true);
    expect(small.checks.find((c) => c.label === "Above the section's threshold")).toMatchObject({ ok: false, detail: expect.stringMatching(/no TDS/) });

    b3 = await bill(B, "V-CON", "2026-08-05", "CON/04", 20_000);
    await cell.settle();
    // ₹40,000 already taxed + ₹20,000 + ₹25,000 + ₹20,000 = ₹1,05,000 > ₹1,00,000: every untaxed bill of the year is now liable.
    const p3 = await plan(B, "deduct_tds", { section: "194C", itemId: itemOf(b3, "V-CON") });
    expect(failing(p3)).toEqual([]);
    expect(p3.checks.find((x) => x.label === "Above the section's threshold")?.detail).toMatch(/2 earlier bill\(s\) of the year are included/);
    expect(amt(p3)).toBe(R(400 + 400 + 500).toString());
  });

  it("FIN-TAX-03 the first crossing of the year's threshold includes the earlier bills of the year", async () => {
    await party("V-CON2", "vendor", { pan: "AAACV1234H" });
    await cell.settle();
    const a = await bill(B, "V-CON2", "2026-06-01", "C2/01", 25_000);
    const b = await bill(B, "V-CON2", "2026-07-01", "C2/02", 28_000);
    const c = await bill(B, "V-CON2", "2026-08-01", "C2/03", 60_000);
    await cell.settle();
    const p = await planCommit(B, "deduct_tds", { section: "194C", itemId: itemOf(c, "V-CON2") });
    // 2% of ₹60,000 + ₹25,000 + ₹28,000.
    expect(amt(p)).toBe(R(1_200 + 500 + 560).toString());
    expect(p.checks.find((x) => x.label === "Above the section's threshold")?.detail).toMatch(/2 earlier bill\(s\) of the year are included/);
    // Never twice: the caught-up bills are already deducted.
    const again = await plan(B, "deduct_tds", { section: "194C", itemId: itemOf(a, "V-CON2") });
    expect(failing(again)).toContain("Not already deducted");
    const againB = await plan(B, "deduct_tds", { section: "194C", itemId: itemOf(b, "V-CON2") });
    expect(failing(againB)).toContain("Not already deducted");
    // The deduction settles part of each bill: the supplier's open amount falls by the TDS.
    const v = await cell.subledger.view(T, B, CTRL, "payable", "2026-10-31", "V-CON2");
    expect(v.items.find((x) => x.journalId === a)?.inrOpen).toBe((R(25_000 * 1.18) - R(500)).toString());
  });

  it("FIN-TAX-03 without a PAN the higher rate applies (s.206AA), shown as a warning", async () => {
    nopan = await bill(B, "V-NOPAN", "2026-09-10", "NP/01", 80_000);
    await cell.settle();
    const p = await planCommit(B, "deduct_tds", { section: "194J", itemId: itemOf(nopan, "V-NOPAN") });
    expect(amt(p)).toBe(R(16_000).toString());   // 20%, not 10%
    expect(p.checks.find((c) => /PAN is in the party master/.test(c.label))).toMatchObject({ ok: false, blocking: false });
  });

  it("FIN-TAX-03 payment before credit: TDS on the advance, and the bill is taxed only on the rest", async () => {
    const adv = await journal(B, "2026-09-01", "Advance to V-PRO", [L("CREDITORS", R(54_000), { partyId: "V-PRO" }), L("BANK", -R(54_000))], "payment");
    await cell.settle();
    const pa = await planCommit(B, "deduct_tds", { section: "194J", advanceJournalId: adv });
    expect(amt(pa)).toBe(R(6_000).toString());   // ₹54,000 paid net of 10%: gross ₹60,000
    const bl = await bill(B, "V-PRO", "2026-09-20", "PRO/01", 100_000);
    await cell.settle();
    const pb = await planCommit(B, "deduct_tds", { section: "194J", itemId: itemOf(bl, "V-PRO") });
    expect(amt(pb)).toBe(R(4_000).toString());   // ₹1,00,000 less the ₹60,000 already taxed
    expect(pb.summary).toMatch(/already taxed on an advance/);
    const mine = (await tdsOf(B)).deductions.filter((d) => d.partyId === "V-PRO");
    expect(mine.reduce((a, d) => a + BigInt(d.tds), 0n)).toBe(R(10_000));   // 10% of the bill, once
    expect(failing(await plan(B, "deduct_tds", { section: "194J", advanceJournalId: adv }))).toContain("Not already deducted");
  });

  it("FIN-TAX-03 a lower-deduction certificate sets the rate while valid; an expired one blocks", async () => {
    const b = await bill(B, "V-CERT", "2026-09-15", "CE/01", 40_000);
    await cell.settle();
    const expired = await plan(B, "deduct_tds", { section: "194C", itemId: itemOf(b, "V-CERT"), certificate: { number: "LDC123", ratePercent: 0.5, validTo: "2026-06-30" } });
    expect(failing(expired)).toContain("The lower-deduction certificate is valid on the date");
    const p = await planCommit(B, "deduct_tds", { section: "194C", itemId: itemOf(b, "V-CERT"), certificate: { number: "LDC124", ratePercent: 0.5, validTo: "2027-03-31" } });
    expect(amt(p)).toBe(R(200).toString());
  });

  it("FIN-TAX-03 a deposit carries its challan; a late one shows interest; the same challan is not recorded twice", async () => {
    // August: ₹2,260 for V-CON2 (the catch-up), deposited on time.
    const onTime = await planCommit(B, "deposit_tds", { period: "2026-08", section: "194C", bsr: "0510032", challanNo: "00123", depositedOn: "2026-09-05" }, TREAS);
    expect(amt(onTime)).toBe(R(2_260).toString());
    expect(onTime.checks.find((c) => /due date 2026-09-07/.test(c.label))?.ok).toBe(true);
    // The same challan again, for another month, is refused before anything is posted.
    const dup = await plan(B, "deposit_tds", { period: "2026-09", section: "194J", bsr: "0510032", challanNo: "00123", depositedOn: "2026-09-05" });
    expect(failing(dup)).toContain("The challan is not already recorded");
    // September 194J (₹16,000 + ₹6,000 + ₹4,000), deposited on 20 October: due 7 October, one month late.
    const late = await planCommit(B, "deposit_tds", { period: "2026-09", section: "194J", bsr: "0510032", challanNo: "00456", depositedOn: "2026-10-20" }, TREAS);
    expect(amt(late)).toBe(R(26_000).toString());
    expect(late.checks.find((c) => /due date/.test(c.label))).toMatchObject({ ok: false, blocking: false });
    expect((late.data as { interest: string }).interest).toBe(R(390).toString());
    expect(failing(await plan(B, "deposit_tds", { period: "2026-09", section: "194J", bsr: "0510032", challanNo: "00457", depositedOn: "2026-10-21" })))
      .toContain("TDS deducted in the month and not yet deposited");

    const reg = await tdsOf(B);
    expect(reg.rows.find((r) => r.period === "2026-08" && r.section === "194C")).toMatchObject({ deducted: R(2_260).toString(), outstanding: "0", dueDate: "2026-09-07" });
    expect(reg.rows.find((r) => r.period === "2026-09" && r.section === "194J")).toMatchObject({ deducted: R(26_000).toString(), deposited: R(26_000).toString(), outstanding: "0", late: false });
    expect(reg.rows.find((r) => r.period === "2026-05" && r.section === "194C")).toMatchObject({ outstanding: R(800).toString(), late: true });
    expect(reg.challans.map((c) => `${c.bsr}/${c.challanNo}`)).toEqual(["0510032/00123", "0510032/00456"]);
  });
});

// ====================================================================== FIN-TAX-02 r.37
describe("FIN-TAX-02 input credit reversal and re-availment (r.37)", () => {
  const B = "tx1";
  let b: string;
  it("FIN-TAX-02 credit unpaid after 180 days is reversed, and re-availed only for what is then paid", async () => {
    b = await bill(B, "V-ITC", "2026-04-02", "ITC/01", 10_000);
    await cell.settle();
    const early = await plan(B, "reverse_itc", { journalId: b, kind: "unpaid_180", date: "2026-09-28", reason: "supplier unpaid 180 days" });
    expect(failing(early)).toContain("180 days have passed since the invoice (2026-09-29)");
    const rev = await planCommit(B, "reverse_itc", { journalId: b, kind: "unpaid_180", date: "2026-10-01", reason: "supplier unpaid 180 days" });
    expect(amt(rev)).toBe(R(1_800).toString());
    expect(failing(await plan(B, "reverse_itc", { journalId: b, kind: "unpaid_180", date: "2026-10-02", reason: "again" }))).toContain("Within what can be reversed");
    // Nothing paid yet: nothing to re-avail.
    expect(failing(await plan(B, "reverse_itc", { journalId: b, kind: "reavail", date: "2026-10-05", reason: "paid" }))).toContain("The supplier has been paid for what is re-availed");
    await journal(B, "2026-10-10", "Half of ITC/01", [L("CREDITORS", R(5_900), { partyId: "V-ITC", dimensions: { bill: b } }), L("BANK", -R(5_900))], "payment");
    await cell.settle();
    const back = await planCommit(B, "reverse_itc", { journalId: b, kind: "reavail", date: "2026-10-15", reason: "half paid on 10 October" });
    expect(amt(back)).toBe(R(900).toString());
    expect(failing(await plan(B, "reverse_itc", { journalId: b, kind: "reavail", date: "2026-10-16", reason: "again" }))).toContain("The supplier has been paid for what is re-availed");
    const gl = await cell.gl.state(T, B);
    expect(gl.accounts.get("ITCREV")?.nature).toBe("expense");
  });
});

// ====================================================================== FIN-TAX-02 GSTR-2B
describe("FIN-TAX-02 GSTR-2B reconciliation", () => {
  const B = "tx2";
  let ineligible: string;
  beforeAll(async () => {
    await bill(B, "S-ONE", "2026-10-03", "A-1", 10_000);          // matched
    await bill(B, "S-ONE", "2026-10-04", "A-2", 5_000);           // 2B shows ₹850, not ₹900
    await bill(B, "S-ONE", "2026-10-05", "A-3", 2_000);           // listed twice in 2B
    await bill(B, "S-TWO", "2026-10-06", "B-1", 2_000);           // not in 2B
    await bill(B, "S-TWO", "2026-10-07", "B-2", 3_000);           // in November's 2B
    ineligible = await bill(B, "S-THREE", "2026-10-08", "C-1", 1_000);   // blocked credit
    await journal(B, "2026-10-10", "Invoice INV-1", [L("DEBTORS", R(11_800), { partyId: "C-ONE", dimensions: { doc: "INV-1" } }), L("FEES", -R(10_000)), L("GSTOUT", -R(1_800))], "sales");
    await journal(B, "2026-10-31", "October set-off", [L("GSTOUT", R(1_000)), L("GSTIN", -R(1_000))]);
    await cell.settle();
    const line = (gstin: string, docNo: string, date: string, taxable: number, tax: number, itcAvailable = true) =>
      ({ supplierGstin: gstin, docNo, date, taxable: R(taxable).toString(), tax: R(tax).toString(), itcAvailable });
    await cell.tax.import2b(T, B, STAFF, "2026-10", [
      line(GSTIN(5), "A 1", "2026-10-03", 10_000, 1_800), line(GSTIN(5), "A-2", "2026-10-04", 5_000, 850),
      line(GSTIN(5), "A-3", "2026-10-05", 2_000, 360), line(GSTIN(5), "A/3", "2026-10-05", 2_000, 360),
      line(GSTIN(7), "C-1", "2026-10-08", 1_000, 180), line(GSTIN(7), "C-9", "2026-10-09", 4_000, 720)]);
    await cell.tax.import2b(T, B, STAFF, "2026-11", [line(GSTIN(6), "B-2", "2026-11-02", 3_000, 540)]);
    await cell.tax.decideEligibility(T, B, STAFF, ineligible, false, "motor vehicle: blocked under s.17(5)");
  });

  it("FIN-TAX-02 every invoice has an explicit status, and only eligible, available, agreed credit is claimable", async () => {
    const r = await cell.tax.reconciliation(T, B, "2026-10");
    const st = (doc: string) => r.rows.find((x) => x.docNo === doc)?.status;
    expect(st("A-1")).toBe("matched");
    expect(st("A-2")).toBe("amount_mismatch");
    expect(st("A-3")).toBe("duplicate");
    expect(st("B-1")).toBe("missing_in_2b");
    expect(st("B-2")).toBe("timing");
    expect(st("C-1")).toBe("ineligible");
    expect(st("C-9")).toBe("missing_in_books");
    expect(r.totals.claimable).toBe(R(1_800 + 850).toString());
    expect(r.totals.books).toBe(R(1_800 + 900 + 360 + 360 + 540 + 180).toString());
    // Totals bridge to the GL: invoices less what was set off against output tax is the GST input movement, nothing unexplained.
    expect(r.bridge).toMatchObject({ glMovement: R(4_140 - 1_000).toString(), utilised: R(1_000).toString(), unexplained: "0" });
  });

  it("FIN-TAX-02 eligibility is a person's decision, separate from availability; a re-import replaces the period", async () => {
    await expect(cell.tax.decideEligibility(T, B, STAFF, uuid(), true, "no such bill")).rejects.toThrow(/not a purchase with GST input credit/);
    const again = await cell.tax.import2b(T, B, STAFF, "2026-11", [{ supplierGstin: GSTIN(6), docNo: "B-2", date: "2026-11-02", taxable: R(3_000).toString(), tax: R(540).toString(), itcAvailable: true }]);
    expect(again.lines).toBe(1);
    expect((await cell.tax.view(T, B, CTRL)).imports.filter((i) => i.period === "2026-11")).toHaveLength(1);
  });
});

// ====================================================================== FIN-TAX-04
describe("FIN-TAX-04 returns from preparation to acknowledgement", () => {
  const B = "tx2";
  it("FIN-TAX-04 a prepared GSTR-3B is not filed; its reviewer differs from its preparer; changed books stop a submission", async () => {
    const p = await cell.tax.prepareReturn(T, B, STAFF, "GSTR-3B", "2026-10");
    expect(p).toMatchObject({ status: "prepared", filed: false });
    expect(p.content.totals).toMatchObject({ outputTax: R(1_800).toString(), itcClaimable: R(2_650).toString(), itcIneligible: R(180).toString(), netPayable: R(1_800 - 2_650).toString() });
    await expect(cell.tax.review(T, B, STAFF, p.returnId, "approved", null)).rejects.toThrow();   // no tax.approve, and the preparer
    await expect(cell.tax.submit(T, B, CTRL, p.returnId, "portal")).rejects.toThrow(/only an approved return/);
    expect((await cell.tax.review(T, B, CTRL, p.returnId, "approved", null)).status).toBe("approved");
    // A late bill changes the books: the approved version can no longer be submitted.
    await bill(B, "S-ONE", "2026-10-20", "A-4", 1_000);
    await cell.settle();
    await expect(cell.tax.submit(T, B, CTRL, p.returnId, "portal")).rejects.toThrow(/books changed/);
    const v2 = await cell.tax.prepareReturn(T, B, STAFF, "GSTR-3B", "2026-10");
    expect(v2.latest).toMatchObject({ version: 2, supersedes: 1 });
    expect(v2.delta).toMatchObject({ itcInBooks: R(180).toString(), outputTax: "0" });
    expect(v2.versions.find((v) => v.version === 1)?.status).toBe("superseded");
    await cell.tax.review(T, B, CTRL, v2.returnId, "approved", null);
    const sub = await cell.tax.submit(T, B, CTRL, v2.returnId, "GST portal");
    expect(sub).toMatchObject({ status: "submitted", filed: false });
    await expect(cell.tax.prepareReturn(T, B, STAFF, "GSTR-3B", "2026-10")).resolves.toMatchObject({ status: "submitted" });   // unchanged: no new version
    const ack = await cell.tax.acknowledge(T, B, STAFF, v2.returnId, { ackNo: "AA2910260012345", ackDate: "2026-11-18" });
    expect(ack).toMatchObject({ status: "filed", filed: true });
    const kept = (await cell.tax.returns(T, B, CTRL)).find((r) => r.returnId === v2.returnId)!;
    expect(kept.filedVersion).toMatchObject({ version: 2, ackNo: "AA2910260012345", ackDate: "2026-11-18" });
  });

  it("FIN-TAX-04 a rejected return stays unfiled with a case, and is prepared again", async () => {
    const p = await cell.tax.prepareReturn(T, B, STAFF, "GSTR-1", "2026-10");
    expect(p.content.totals).toMatchObject({ invoices: "1", b2b: "1", tax: R(1_800).toString(), glOutput: R(800).toString() });
    await cell.tax.review(T, B, CTRL, p.returnId, "approved", null);
    await cell.tax.submit(T, B, CTRL, p.returnId, "GST portal");
    await expect(cell.tax.prepareReturn(T, B, STAFF, "GSTR-1", "2026-10")).resolves.toMatchObject({ status: "submitted" });
    const rej = await cell.tax.reject(T, B, STAFF, p.returnId, "invalid GSTIN of recipient on row 1");
    expect(rej).toMatchObject({ status: "rejected", filed: false });
    expect((await cell.tax.view(T, B, CTRL)).cases.find((c) => c.kind === "return_rejected")).toMatchObject({ status: "open", detail: expect.stringMatching(/invalid GSTIN/) });
    const again = await cell.tax.prepareReturn(T, B, STAFF, "GSTR-1", "2026-10");
    expect(again.latest).toMatchObject({ version: 2, supersedes: 1, status: "prepared" });
    expect(again.versions.find((v) => v.version === 1)?.status).toBe("rejected");
  });

  it("FIN-TAX-04 26Q is quarterly and is built from the TDS ledger and its challans", async () => {
    await expect(cell.tax.prepareReturn(T, "tx1", STAFF, "26Q", "2026-09")).rejects.toThrow(/quarterly/);
    const q = await cell.tax.prepareReturn(T, "tx1", STAFF, "26Q", "2026-Q2");   // July to September
    const t = q.content.totals as unknown as Record<string, string>;
    expect(BigInt(t.tds!) - BigInt(t.deposited!)).toBe(BigInt(t.shortDeposit!));
    expect(Number(t.withoutPan)).toBeGreaterThanOrEqual(1);
    expect(q.status).toBe("prepared");
  });
});
