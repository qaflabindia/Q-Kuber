/**
 * Finance requirements for payables and receivables (CFO gate G2). Each test is named by the requirement it proves:
 *   FIN-AP-01   one liability per document (numbers normalised), possible duplicates reviewed and distinguished
 *   FIN-AP-02   the supplier balance ties to the invoice and its tax lines; a bank-change hold stops payment, not the liability
 *   FIN-AP-03   part-paid items age only their residual; historic ageing excludes later settlements; a supplier statement
 *               is reconciled by document and a missing credit becomes a case; disputes stay visible
 *   FIN-AP-04   payment proposals: MSME first, cash-capped, maker-checker; two batches cannot reserve the same residual;
 *               a beneficiary change voids the approval
 *   FIN-AP-05   submitted, unknown, inquiry, accepted, settled from the statement, rejected and returned payments: a timeout
 *               cannot release a duplicate payment; settlement clears the bills once; a return reinstates the bill with the
 *               statement line as evidence
 *   FIN-AP-06   bank file export and re-export marking
 *   FIN-REV-04  ₹9,800 against ₹10,000 clears only with a supported difference; otherwise the residual or unapplied cash stays
 *   FIN-REV-05  one receipt settles three invoices with exact residuals; disputed balances stay visible; reminders need
 *               configured authority and respect disputes and freezes
 *   FIN-REV-06  allowance for credit losses by framework; gross, allowance and net reconcile; write-off maker-checker;
 *               recovery keeps the write-off trail
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuid, type Line } from "@kuber/contracts";
import type { Cell } from "@kuber/core";
import { enrol, startCell } from "./helpers.ts";

const T = "apar";
const SU = "superuser:ravi", CTRL = "controller:asha", TREAS = "treasurer:meena", STAFF = "staff:pia";
/** Verifies suppliers' bank changes; the conflict matrix keeps them from approving payments to those suppliers. */
const VERIFIER = "treasurer:tara";
const clock = { value: "2026-10-31" };
let cell: Cell, stop: () => Promise<void>;

const L = (accountId: string, amount: bigint, extra: Partial<Line> = {}): Line => ({ accountId, amount: amount.toString(), dimensions: {}, ...extra });
const R = (rupees: number) => BigInt(Math.round(rupees * 100));
async function journal(book: string, txnDate: string, narration: string, lines: Line[], voucherType = "journal") {
  const journalId = uuid();
  await cell.gl.execute(T, book, { kind: "PostJournal", journalId, txnDate, narration, voucherType, lines }, { principal: SU });
  return journalId;
}
/** A supplier bill: expense plus 18% GST input, credited to the supplier with its document number. */
const bill = (book: string, party: string, date: string, doc: string | null, base: number, dims: Record<string, string> = {}) => journal(book, date, `Bill ${doc ?? "(no number)"} from ${party}`,
  [L("BIZEXP", R(base)), L("GSTIN", R(base * 0.18)), L("CREDITORS", -R(base * 1.18), { partyId: party, dimensions: { ...(doc ? { doc } : {}), ...dims } })], "purchase");
/** A customer invoice of `total` rupees (no tax, to keep the receipt arithmetic plain). */
const invoice = (book: string, party: string, date: string, doc: string, total: number) => journal(book, date, `Invoice ${doc}`,
  [L("DEBTORS", R(total), { partyId: party, dimensions: { doc } }), L("FEES", -R(total))], "sales");
const itemOf = (journalId: string, account: string, party: string) => `${journalId}:${account}:${party}`;

async function planCommit(book: string, op: string, input: unknown, preparer: string, approver: string) {
  const p = await cell.ops.plan(T, book, preparer, op, input);
  expect(p.blocked, JSON.stringify(p.checks.filter((c) => !c.ok))).toBe(false);
  const r = await cell.ops.commit(T, p.planId, approver, p.hash);
  expect(r.status).toBe("committed");
  await cell.settle();
  return { plan: p, result: r };
}
const BANK_OF = (n: string) => ({ accountNumber: n, ifsc: "HDFC0001234", holderName: `Holder ${n}` });
async function party(id: string, kind: "vendor" | "customer", terms?: { creditDays: number; msme?: boolean }, bankNo?: string) {
  await cell.parties.register(T, STAFF, { partyId: id, entityId: T, kind, name: `Party ${id}`, effectiveFrom: "2026-04-01", ...(terms ? { terms } : {}) });
  if (bankNo) await giveBank(id, bankNo);
}
async function giveBank(id: string, bankNo: string) {
  const ch = await cell.parties.requestBankChange(T, STAFF, id, { bank: BANK_OF(bankNo), effectiveFrom: "2026-04-01" });
  await cell.parties.verifyBankChange(T, VERIFIER, id, ch.changeId, { method: "call_back", reference: "number on file" });
  await cell.parties.releaseBankChange(T, CTRL, id, ch.changeId);
}
type View = Awaited<ReturnType<Cell["subledger"]["view"]>>;
const view = (book: string, side: "payable" | "receivable", asOf?: string, partyId?: string): Promise<View> => cell.subledger.view(T, book, CTRL, side, asOf, partyId);
const item = (v: View, id: string) => v.items.find((x) => x.itemId === id);

beforeAll(async () => {
  const f = await startCell(clock);
  cell = f.cell; stop = f.stop;
  await enrol(cell, T, [SU, CTRL, TREAS, STAFF, VERIFIER]);
  // These requirements test the second-approver control, which a workspace switches on (off by default since 28 Nov 2026).
  await cell.identity.setSettings(T, SU, { soloOwner: false, sodLimitPaise: null, requireSecondApprover: true });
  for (const b of ["ap1", "ap4", "ap5", "ar1"]) {
    await cell.gl.openBook(T, b, T, "company", SU, { framework: "Ind AS" });
    await journal(b, "2026-04-01", "Opening bank", [L("BANK", R(1_000_000)), L("OPENING", -R(1_000_000))], "opening");
  }
  await party("V-ACME", "vendor", { creditDays: 30 }, "50100011112222");
  await party("V-HOLD", "vendor", { creditDays: 30 }, "50100033334444");
  await party("V-MSME", "vendor", { creditDays: 60, msme: true }, "50100055556666");
  await party("V-NOBANK", "vendor", { creditDays: 15 });
  await party("C-ONE", "customer", { creditDays: 30 });
  await party("C-TWO", "customer", { creditDays: 30 });
  await cell.settle();
}, 120_000);
afterAll(async () => { await stop?.(); });

// ====================================================================== FIN-AP-01..03
describe("FIN-AP-01..03 the invoice register and ageing", () => {
  const B = "ap1";
  let b1: string, b2: string;
  beforeAll(async () => {
    b1 = await bill(B, "V-ACME", "2026-08-01", "INV/2026/0042", 10_000);
    b2 = await bill(B, "V-ACME", "2026-09-10", "INV/2026/0050", 5_000);
    await cell.settle();
  });

  it("FIN-AP-01 the same bill through email and upload is one liability, however its number is written", async () => {
    await expect(bill(B, "V-ACME", "2026-08-02", "inv-2026-42", 10_000)).rejects.toThrow(/already in the books/);
    await expect(bill(B, "V-ACME", "2026-08-02", "INV 2026 0042", 10_000)).rejects.toThrow(/duplicate|already in the books/);
    const other = await bill(B, "V-ACME", "2026-08-02", "INV/2026/0043", 10_000);   // a different number is a different bill
    expect((await cell.gl.state(T, B)).journals.has(other)).toBe(true);
  });

  it("FIN-AP-01 similar recurring bills are listed for review and, once distinguished, no longer flagged", async () => {
    const r1 = await bill(B, "V-ACME", "2026-10-01", null, 2_000);
    const r2 = await bill(B, "V-ACME", "2026-10-05", null, 2_000);
    await cell.settle();
    const a = itemOf(r1, "CREDITORS", "V-ACME"), b = itemOf(r2, "CREDITORS", "V-ACME");
    const v = await view(B, "payable");
    expect(v.possibleDuplicates).toContainEqual(expect.objectContaining({ a: expect.any(String), b: expect.any(String), reason: expect.stringMatching(/neither with a document number/) }));
    await expect(cell.subledger.reviewDuplicate(T, B, "auditor:none", { side: "payable", a, b, reason: "two months of rent" })).rejects.toThrow();
    await cell.subledger.reviewDuplicate(T, B, STAFF, { side: "payable", a, b, reason: "October rent and the parking charge: two documents" });
    const after = await view(B, "payable");
    expect(after.possibleDuplicates.find((p) => [p.a, p.b].sort().join() === [a, b].sort().join())).toBeUndefined();
    expect(item(after, a)).toBeDefined();   // both stay liabilities
    expect(item(after, b)).toBeDefined();
  });

  it("FIN-AP-02 the supplier balance ties to the invoice and its GST line", async () => {
    const v = await view(B, "payable");
    const it = item(v, itemOf(b1, "CREDITORS", "V-ACME"))!;
    expect(it).toMatchObject({ docNo: "INV/2026/0042", inrAmount: R(11_800).toString(), dueDate: "2026-08-31" });
    expect(it.tax).toEqual([{ accountId: "GSTIN", name: "GST input credit", amount: R(1_800).toString() }]);
  });

  it("FIN-AP-03 a part-paid bill ages only its residual, and an ageing at an earlier date ignores the later payment", async () => {
    await journal(B, "2026-10-10", "Part payment of INV/2026/0042", [L("CREDITORS", R(5_000), { partyId: "V-ACME", dimensions: { bill: b1 } }), L("BANK", -R(5_000))], "payment");
    await cell.settle();
    const now = item(await view(B, "payable", "2026-10-31"), itemOf(b1, "CREDITORS", "V-ACME"))!;
    expect(now).toMatchObject({ status: "partly_settled", inrOpen: R(6_800).toString(), bucket: "61-90", daysOverdue: 61 });
    const then = item(await view(B, "payable", "2026-09-30"), itemOf(b1, "CREDITORS", "V-ACME"))!;
    expect(then).toMatchObject({ status: "open", inrOpen: R(11_800).toString(), bucket: "1-30" });
    const ageing = (await view(B, "payable", "2026-10-31", "V-ACME")).ageing.rows.find((r) => r.partyId === "V-ACME")!;
    expect(BigInt(ageing.buckets["61-90"])).toBe(R(6_800));
  });

  it("FIN-AP-03 a missing supplier credit on their statement becomes a case, not a netted total", async () => {
    const rec = await cell.subledger.reconcileStatement(T, B, STAFF, { side: "payable", partyId: "V-ACME", asOf: "2026-09-30", statementBalance: R(11_800 + 5_900 + 11_800 - 1_180).toString(),
      lines: [{ docNo: "INV-2026-42", date: "2026-08-01", amount: R(11_800).toString(), kind: "invoice" }, { docNo: "INV/2026/0050", date: "2026-09-10", amount: R(5_900).toString(), kind: "invoice" },
        { docNo: "INV/2026/0043", date: "2026-08-02", amount: R(11_800).toString(), kind: "invoice" }, { docNo: "CN/2026/7", date: "2026-09-20", amount: (-R(1_180)).toString(), kind: "credit" }] });
    expect(rec.matched).toBe(3);
    expect(rec.cases).toEqual([expect.objectContaining({ kind: "missing_in_books", docNo: "CN/2026/7", status: "open", statementAmount: (-R(1_180)).toString() })]);
    expect((await view(B, "payable")).cases.map((c) => c.docNo)).toContain("CN/2026/7");
    const closed = await cell.subledger.resolveCase(T, B, STAFF, rec.cases[0]!.caseId, "credit note received and booked as journal 77");
    expect(closed.status).toBe("resolved");
  });

  it("FIN-AP-03 a disputed amount stays in ageing and is shown separately", async () => {
    const id = itemOf(b2, "CREDITORS", "V-ACME");
    await cell.subledger.dispute(T, B, STAFF, { side: "payable", itemId: id, amount: R(1_000).toString(), reason: "short delivery of 10 units" });
    const v = await view(B, "payable", "2026-10-31", "V-ACME");
    expect(item(v, id)).toMatchObject({ disputed: R(1_000).toString(), inrOpen: R(5_900).toString() });
    expect(BigInt(v.ageing.totals.disputed)).toBe(R(1_000));
    expect(BigInt(v.ageing.totals.total)).toBeGreaterThan(R(5_900));
  });
});

// ====================================================================== FIN-AP-02, 04, 06
describe("FIN-AP-04 / AP-06 payment proposals, the bank file and release", () => {
  const B = "ap4";
  let acme: string, msme: string, held: string, nobank: string, acme2: string;
  beforeAll(async () => {
    acme = await bill(B, "V-ACME", "2026-09-01", "A-100", 10_000);       // due 2026-10-01
    msme = await bill(B, "V-MSME", "2026-09-15", "M-1", 20_000);         // terms 60 days, but MSME: due by 2026-10-30
    held = await bill(B, "V-HOLD", "2026-09-01", "H-1", 3_000);
    nobank = await bill(B, "V-NOBANK", "2026-09-01", "N-1", 1_000);
    acme2 = await bill(B, "V-ACME", "2026-10-20", "A-101", 4_000);       // not yet due
    await cell.settle();
    await cell.parties.requestBankChange(T, STAFF, "V-HOLD", { bank: BANK_OF("50100099990000") });   // held, not yet verified
  });
  const proposal = (input: Record<string, unknown> = {}) => cell.ops.plan(T, B, STAFF, "payment_proposal", { payOn: "2026-10-31", ...input });

  it("FIN-AP-04 MSME first, then by due date; held, unbanked and not-yet-due items left out with the reason", async () => {
    const p = await proposal();
    const pays = p.sections.find((s) => s.title === "Payments")!.rows.map((r) => r[0]);
    expect(pays).toEqual([itemOf(msme, "CREDITORS", "V-MSME"), itemOf(acme, "CREDITORS", "V-ACME")]);
    const out = p.sections.find((s) => s.title === "Not included")!.rows;
    expect(out).toContainEqual(expect.arrayContaining([itemOf(held, "CREDITORS", "V-HOLD"), expect.stringMatching(/payment hold/)]));
    expect(out).toContainEqual(expect.arrayContaining([itemOf(nobank, "CREDITORS", "V-NOBANK"), expect.stringMatching(/no verified and released bank details/)]));
    expect(pays).not.toContain(itemOf(acme2, "CREDITORS", "V-ACME"));
    // FIN-AP-02: the hold stops the payment, not the liability.
    const v = await view(B, "payable");
    expect(item(v, itemOf(held, "CREDITORS", "V-HOLD"))).toMatchObject({ held: true, inrOpen: R(3_540).toString() });
    expect(BigInt(v.ageing.totals.held)).toBe(R(3_540));
  });

  it("FIN-AP-04 the cash limit defers what does not fit", async () => {
    const p = await proposal({ limit: "25000" });
    expect(p.sections.find((s) => s.title === "Payments")!.rows.map((r) => r[0])).toEqual([itemOf(msme, "CREDITORS", "V-MSME")]);
    expect(p.sections.find((s) => s.title === "Not included")!.rows).toContainEqual(expect.arrayContaining([itemOf(acme, "CREDITORS", "V-ACME"), expect.stringMatching(/deferred/)]));
  });

  let batchId: string;
  it("FIN-AP-04 the preparer cannot approve their own batch; two proposals cannot both reserve the same residual", async () => {
    const a = await proposal({ itemIds: [itemOf(acme, "CREDITORS", "V-ACME")] });
    const b = await proposal({ itemIds: [itemOf(acme, "CREDITORS", "V-ACME")] });   // prepared before either is approved
    expect(a.blocked).toBe(false);
    await expect(cell.ops.commit(T, a.planId, STAFF, a.hash)).rejects.toThrow();
    const own = await cell.ops.plan(T, B, CTRL, "payment_proposal", { payOn: "2026-10-31", itemIds: [itemOf(acme, "CREDITORS", "V-ACME")] });
    await expect(cell.ops.commit(T, own.planId, CTRL, own.hash)).rejects.toThrow(/maker-checker/);
    const r = await cell.ops.commit(T, a.planId, TREAS, a.hash);
    expect(r.status).toBe("committed");
    batchId = (a.data as { batchId: string }).batchId;
    await expect(cell.ops.commit(T, b.planId, CTRL, b.hash)).rejects.toThrow(/free to pay|already approved/);
    const again = await proposal({ itemIds: [itemOf(acme, "CREDITORS", "V-ACME")] });
    expect(again.blocked).toBe(true);
    expect(again.sections.find((s) => s.title === "Not included")!.rows).toContainEqual(expect.arrayContaining([expect.stringMatching(/already reserved/)]));
    expect(item(await view(B, "payable"), itemOf(acme, "CREDITORS", "V-ACME"))).toMatchObject({ reserved: R(11_800).toString() });
  });

  it("FIN-AP-06 release needs the bank file; a re-export is marked as such and keeps the earlier hash", async () => {
    const early = await cell.ops.plan(T, B, TREAS, "release_payments", { batchId, bankReference: "UTR123456" });
    expect(early.checks.find((c) => /exported/.test(c.label))).toMatchObject({ ok: false });
    await expect(cell.subledger.exportBatch(T, B, STAFF, batchId)).rejects.toThrow();   // staff may not export
    const e1 = await cell.subledger.exportBatch(T, B, TREAS, batchId);
    expect(e1).toMatchObject({ exportNo: 1, reExport: false });
    expect(e1.file).toContain("50100011112222");
    expect(e1.file).toContain("11800.00");
    const e2 = await cell.subledger.exportBatch(T, B, TREAS, batchId);
    expect(e2).toMatchObject({ exportNo: 2, reExport: true });
    expect(e2.file).toContain(`RE-EXPORT of the same approved batch; earlier file ${e1.fileHash}`);
    expect((await cell.subledger.batches(T, B, CTRL)).find((x) => x.batchId === batchId)!.exports).toHaveLength(2);
  });

  it("FIN-AP-05 the bank's acceptance needs a submitted file and a registered account; the bills stay open", async () => {
    const before = await cell.ops.plan(T, B, TREAS, "release_payments", { batchId, bankReference: "UTR123456" });
    expect(before.checks.find((c) => /submitted to the bank/.test(c.label))).toMatchObject({ ok: false });
    await cell.subledger.submitBatch(T, B, TREAS, batchId, { channel: "bank_portal", submissionRef: "PORTAL-1001" });
    const after = await cell.ops.plan(T, B, TREAS, "release_payments", { batchId, bankReference: "UTR123456" });
    expect(after.checks.find((c) => /submitted to the bank/.test(c.label))).toMatchObject({ ok: true });
    // No statement feed for BANK in this book: a payment here could never settle from the statement.
    expect(after.checks.find((c) => /registered bank account/.test(c.label))).toMatchObject({ ok: false });
    expect(after.blocked).toBe(true);
    expect(item(await view(B, "payable"), itemOf(acme, "CREDITORS", "V-ACME"))).toMatchObject({ reserved: R(11_800).toString() });
    await expect(cell.subledger.voidBatch(T, B, TREAS, batchId, "changed our mind")).rejects.toThrow(/bank may hold it/);
  });

  it("FIN-AP-04 a beneficiary change after approval voids it: no export, no release", async () => {
    const p = await proposal({ itemIds: [itemOf(msme, "CREDITORS", "V-MSME")] });
    await cell.ops.commit(T, p.planId, TREAS, p.hash);
    const id = (p.data as { batchId: string }).batchId;
    await giveBank("V-MSME", "50100077778888");
    await expect(cell.subledger.exportBatch(T, B, TREAS, id)).rejects.toThrow(/bank details changed/);
    const rel = await cell.ops.plan(T, B, TREAS, "release_payments", { batchId: id, bankReference: "UTR999" });
    expect(rel.blocked).toBe(true);
    const voided = await cell.subledger.voidBatch(T, B, TREAS, id, "beneficiary changed after approval");
    expect(voided.status).toBe("voided");
    // The reservation is gone: a new proposal (with the new details) can pay it.
    const fresh = await proposal({ itemIds: [itemOf(msme, "CREDITORS", "V-MSME")] });
    expect(fresh.blocked).toBe(false);
  });
});

// ====================================================================== FIN-AP-05
describe("FIN-AP-05 payment status: unknown outcomes, settlement from the statement, returns", () => {
  const B = "ap6";
  let acme: string, msme: string, batchId: string, journalBefore = 0;
  const stmt = (from: string, to: string, rows: string) => cell.bank.importStatement(T, B, TREAS, { bankAccountId: "HDFC-AP6", periodFrom: from, periodTo: to,
    statementAccount: { accountNumber: "50100060606060", ifsc: "HDFC0001234" }, csv: `Date,Narration,Ref,Withdrawal,Deposit,Balance\n${rows}` });
  const batch = async () => (await cell.subledger.batches(T, B, CTRL)).find((x) => x.batchId === batchId)!;
  const paytransit = async () => (await cell.gl.state(T, B)).journals ? [...(await cell.gl.state(T, B)).journals.values()]
    .flatMap((j) => j.lines).filter((l) => l.accountId === "PAYTRANSIT").reduce((a, l) => a + BigInt(l.amount), 0n) : 0n;
  const lineOf = async (statementId: string, rowNo = 1) => (await cell.bank.statementInfo(T, "HDFC-AP6")).find((x) => x.statementId === statementId)!.rows.find((r) => r.rowNo === rowNo)!.txnId!;

  let saved = "";
  afterAll(() => { clock.value = saved; });
  beforeAll(async () => {
    saved = clock.value; clock.value = "2026-11-15";
    await cell.gl.openBook(T, B, T, "company", SU, { framework: "Ind AS" });
    await journal(B, "2026-09-30", "Opening bank", [L("BANK", R(1_000_000)), L("OPENING", -R(1_000_000))], "opening");
    await cell.bank.registerAccount(T, B, TREAS, { bankAccountId: "HDFC-AP6", glAccountId: "BANK", bankName: "HDFC Bank", accountNumber: "50100060606060", ifsc: "HDFC0001234", openingDate: "2026-10-01" });
    await stmt("2026-10-01", "2026-10-31", "2026-10-31,INTEREST,INT1,,0.00,1000000.00");
    acme = await bill(B, "V-ACME", "2026-09-01", "A-600", 10_000);   // ₹11,800
    msme = await bill(B, "V-MSME", "2026-09-20", "M-600", 5_000);    // ₹5,900
    await cell.settle();
    const p = await cell.ops.plan(T, B, STAFF, "payment_proposal", { payOn: "2026-10-31", itemIds: [itemOf(acme, "CREDITORS", "V-ACME"), itemOf(msme, "CREDITORS", "V-MSME")] });
    expect(p.blocked, JSON.stringify(p.checks.filter((c) => !c.ok))).toBe(false);
    await cell.ops.commit(T, p.planId, TREAS, p.hash);
    batchId = (p.data as { batchId: string }).batchId;
    await cell.subledger.exportBatch(T, B, TREAS, batchId);
  }, 60_000);

  it("FIN-AP-05 a timeout is unknown, never failed: nothing can release a second payment until the bank is asked by the original reference", async () => {
    await expect(cell.subledger.submitBatch(T, B, STAFF, batchId, { channel: "bank_portal", submissionRef: "PORTAL-778" })).rejects.toThrow();   // staff may not submit
    await cell.subledger.submitBatch(T, B, TREAS, batchId, { channel: "bank_portal", submissionRef: "PORTAL-778" });
    await expect(cell.subledger.markUnknown(T, B, TREAS, batchId, "x")).rejects.toThrow(/say what happened/);
    expect(await cell.subledger.markUnknown(T, B, TREAS, batchId, "portal timed out after the upload")).toMatchObject({ status: "unknown" });
    // Every path to a second payment is closed.
    await expect(cell.subledger.submitBatch(T, B, TREAS, batchId, { channel: "bank_portal", submissionRef: "PORTAL-779" })).rejects.toThrow(/inquire with the bank by that reference/);
    await expect(cell.subledger.exportBatch(T, B, TREAS, batchId)).rejects.toThrow(/only an approved batch is exported/);
    await expect(cell.subledger.voidBatch(T, B, TREAS, batchId, "start again")).rejects.toThrow(/bank may hold it/);
    const rel = await cell.ops.plan(T, B, TREAS, "release_payments", { batchId, bankReference: "UTR555001" });
    expect(rel.blocked).toBe(true);
    expect(rel.checks.find((c) => /submitted/.test(c.label))!.detail).toMatch(/inquire with the bank by that reference/);
    const again = await cell.ops.plan(T, B, STAFF, "payment_proposal", { payOn: "2026-10-31", itemIds: [itemOf(acme, "CREDITORS", "V-ACME")] });
    expect(again.blocked).toBe(true);
    expect(again.sections.find((s) => s.title === "Not included")!.rows).toContainEqual(expect.arrayContaining([expect.stringMatching(/already reserved/)]));
    // The inquiry carries the original reference; staff cannot record it.
    await expect(cell.subledger.inquire(T, B, STAFF, batchId, { inquiryRef: "HDFC-TKT-1", finding: "received", note: "bank has it" })).rejects.toThrow();
    const b = await cell.subledger.inquire(T, B, TREAS, batchId, { inquiryRef: "HDFC-TKT-99812", finding: "received", bankReference: "UTR555001", note: "relationship manager confirms the file was received at 11:02" });
    expect(b).toMatchObject({ status: "submitted", bankReference: "UTR555001" });
    expect(b.inquiries[0]).toMatchObject({ submissionRef: "PORTAL-778", inquiryRef: "HDFC-TKT-99812", finding: "received" });
  });

  it("FIN-AP-05 acceptance is not settlement: the bills stay open, the money sits in payments in transit", async () => {
    journalBefore = (await cell.gl.state(T, B)).journals.size;
    const { plan } = await planCommit(B, "release_payments", { batchId, bankReference: "UTR555001", valueDate: "2026-11-02" }, STAFF, TREAS);
    expect(await batch()).toMatchObject({ status: "acknowledged", bankReference: "UTR555001", ackJournalId: (plan.data as { journalId: string }).journalId });
    const v = await view(B, "payable");
    expect(item(v, itemOf(acme, "CREDITORS", "V-ACME"))).toMatchObject({ inrOpen: R(11_800).toString(), reserved: R(11_800).toString() });
    expect(item(v, itemOf(msme, "CREDITORS", "V-MSME"))).toMatchObject({ inrOpen: R(5_900).toString() });
    expect(await paytransit()).toBe(R(17_700));
    const settle = await cell.ops.plan(T, B, TREAS, "settle_payments", { batchId });
    expect(settle.blocked).toBe(true);
    expect(settle.checks.find((c) => /statement shows the whole payment/.test(c.label))).toMatchObject({ ok: false });
  });

  let debitStatement: string;
  it("FIN-AP-05 the statement line clears the acceptance; settlement then clears each bill once", async () => {
    const r = await stmt("2026-11-01", "2026-11-05", "2026-11-02,BULK NEFT UTR555001,UTR555001,17700.00,,982300.00");
    expect(r.status).toBe("verified");
    debitStatement = r.statementId;
    await cell.settle();
    const { plan } = await planCommit(B, "settle_payments", { batchId }, STAFF, TREAS);
    expect((plan.data as { statementTxnIds: string[] }).statementTxnIds).toEqual([await lineOf(debitStatement)]);
    const j = (await cell.gl.state(T, B)).journals.get((plan.data as { journalId: string }).journalId)!;
    expect(j.txnDate).toBe("2026-11-02");
    expect(j.lines.find((l) => l.partyId === "V-ACME")).toMatchObject({ accountId: "CREDITORS", amount: R(11_800).toString(), dimensions: { bill: acme } });
    const v = await view(B, "payable");
    expect(item(v, itemOf(acme, "CREDITORS", "V-ACME"))).toBeUndefined();
    expect(item(v, itemOf(msme, "CREDITORS", "V-MSME"))).toBeUndefined();
    expect(await paytransit()).toBe(0n);
    expect(await batch()).toMatchObject({ status: "settled" });
    // Settled once: a second settlement is refused, and only two journals were added (acceptance, settlement).
    expect((await cell.ops.plan(T, B, TREAS, "settle_payments", { batchId })).blocked).toBe(true);
    expect((await cell.gl.state(T, B)).journals.size).toBe(journalBefore + 2);
    // The bank account reconciles to the statement: nothing outstanding.
    const rec = await cell.bank.reconciliation(T, B, "HDFC-AP6", "2026-11-05");
    expect(rec.outstandingPayments).toEqual([]);
  });

  it("FIN-AP-05 a returned payment reinstates that supplier's bill, with the statement line as its evidence", async () => {
    const r = await stmt("2026-11-06", "2026-11-10", "2026-11-07,RETURN UTR555001 ACCOUNT CLOSED,UTR555001,,5900.00,988200.00");
    await cell.settle();
    const txn = await lineOf(r.statementId);
    const wrong = await cell.ops.plan(T, B, TREAS, "record_payment_return", { batchId, itemId: itemOf(acme, "CREDITORS", "V-ACME"), statementTxnId: txn, reason: "account closed" });
    expect(wrong.blocked).toBe(true);   // ₹5,900 came back, not ACME's ₹11,800
    const { plan } = await planCommit(B, "record_payment_return", { batchId, itemId: itemOf(msme, "CREDITORS", "V-MSME"), statementTxnId: txn, reason: "beneficiary account closed" }, STAFF, TREAS);
    const v = await view(B, "payable");
    const back = itemOf((plan.data as { journalId: string }).journalId, "CREDITORS", "V-MSME");
    // The obligation is open again, linked to the original bill and keeping its due date.
    const msmeDue = (await view(B, "payable", "2026-09-20")).items.find((x) => x.itemId === itemOf(msme, "CREDITORS", "V-MSME"))!.dueDate;
    expect(item(v, back)).toMatchObject({ inrOpen: R(5_900).toString(), dueDate: msmeDue });
    expect((await cell.gl.state(T, B)).journals.get((plan.data as { journalId: string }).journalId)!.lines.find((l) => l.accountId === "CREDITORS")!.dimensions).toMatchObject({ reinstates: msme });
    expect(item(v, itemOf(msme, "CREDITORS", "V-MSME"))).toBeUndefined();
    expect(item(v, itemOf(acme, "CREDITORS", "V-ACME"))).toBeUndefined();
    expect((await batch()).returns).toEqual([expect.objectContaining({ itemId: itemOf(msme, "CREDITORS", "V-MSME"), statementTxnId: txn, journalId: (plan.data as { journalId: string }).journalId })]);
    expect(await cell.bank.clearedOf(T, B, "BANK", (plan.data as { journalId: string }).journalId)).toMatchObject({ amount: R(5_900), txnIds: [txn] });
    expect((await cell.ops.plan(T, B, TREAS, "record_payment_return", { batchId, itemId: itemOf(msme, "CREDITORS", "V-MSME"), statementTxnId: txn, reason: "again" })).blocked).toBe(true);
    // The reinstated bill can be proposed again (with the supplier's new account, once released).
    const p = await cell.ops.plan(T, B, STAFF, "payment_proposal", { payOn: "2026-11-10", itemIds: [back] });
    expect(p.sections.find((s) => s.title === "Payments")!.rows.map((x) => x[0])).toEqual([back]);
  });

  it("FIN-AP-05 a rejection frees the amounts; an inquiry finding 'not received' allows a marked resubmission", async () => {
    const b2 = await bill(B, "V-ACME", "2026-10-05", "A-601", 1_000);   // ₹1,180
    await cell.settle();
    const prop = await planCommit(B, "payment_proposal", { payOn: "2026-11-10", itemIds: [itemOf(b2, "CREDITORS", "V-ACME")] }, STAFF, TREAS);
    const id = (prop.plan.data as { batchId: string }).batchId;
    await cell.subledger.exportBatch(T, B, TREAS, id);
    await cell.subledger.submitBatch(T, B, TREAS, id, { channel: "host_to_host", submissionRef: "H2H-0001" });
    await cell.subledger.markUnknown(T, B, TREAS, id, "no acknowledgement file after 4 hours");
    const nr = await cell.subledger.inquire(T, B, CTRL, id, { inquiryRef: "HDFC-TKT-5", finding: "not_received", note: "the bank has no record of H2H-0001" });
    expect(nr.status).toBe("approved");
    await expect(cell.subledger.submitBatch(T, B, TREAS, id, { channel: "host_to_host", submissionRef: "H2H-0002" })).rejects.toThrow(/export the batch again/);
    const e2 = await cell.subledger.exportBatch(T, B, TREAS, id);
    expect(e2).toMatchObject({ exportNo: 2, reExport: true });
    await cell.subledger.submitBatch(T, B, TREAS, id, { channel: "host_to_host", submissionRef: "H2H-0002" });
    await planCommit(B, "release_payments", { batchId: id, bankReference: "UTR777", valueDate: "2026-11-10" }, STAFF, TREAS);
    expect(await paytransit()).toBe(R(1_180));
    await planCommit(B, "reject_payments", { batchId: id, reason: "beneficiary IFSC not valid for NEFT", bankReference: "RJ-12", date: "2026-11-10" }, STAFF, TREAS);
    expect(await paytransit()).toBe(0n);
    const v = await view(B, "payable");
    expect(item(v, itemOf(b2, "CREDITORS", "V-ACME"))).toMatchObject({ inrOpen: R(1_180).toString() });
    expect(item(v, itemOf(b2, "CREDITORS", "V-ACME"))!.reserved ?? "0").toBe("0");
    expect((await cell.subledger.batches(T, B, CTRL)).find((x) => x.batchId === id)).toMatchObject({ status: "rejected" });
  });
});

describe("FIN-AP-04 input credit at risk (POL-109)", () => {
  it("FIN-AP-04 a bill with GST credit unpaid at day 150 is proposed ahead of earlier due dates, even when its own due date is later", async () => {
    const B = "ap5";
    const late = await bill(B, "V-ACME", "2026-05-15", "ITC-1", 1_000, { due: "2027-01-31" });   // day 169 on 31 October; credit lost at day 180
    const normal = await bill(B, "V-ACME", "2026-09-20", "N-2", 1_000);                           // due 20 October
    await cell.settle();
    const p = await cell.ops.plan(T, B, STAFF, "payment_proposal", { payOn: "2026-10-31" });
    const rows = p.sections.find((s) => s.title === "Payments")!.rows;
    expect(rows.map((r) => r[0])).toEqual([itemOf(late, "CREDITORS", "V-ACME"), itemOf(normal, "CREDITORS", "V-ACME")]);
    expect(rows[0]![4]).toBe("input credit at risk");
    const capped = await cell.ops.plan(T, B, STAFF, "payment_proposal", { payOn: "2026-10-31", limit: "1180" });
    expect(capped.sections.find((s) => s.title === "Payments")!.rows.map((r) => r[0])).toEqual([itemOf(late, "CREDITORS", "V-ACME")]);
    const short = await cell.ops.plan(T, B, STAFF, "payment_proposal", { payOn: "2026-10-31", limit: "1" });
    expect(short.checks.find((c) => /POL-109/.test(c.label))).toMatchObject({ ok: false, blocking: false, detail: expect.stringContaining("ITC-1") });
    const after = await cell.ops.plan(T, B, STAFF, "payment_proposal", { payOn: "2026-11-15" });
    expect(after.checks.find((c) => /past day 180/.test(c.label))).toMatchObject({ ok: false, blocking: false, detail: expect.stringContaining("r.37") });
  });
});

// ====================================================================== FIN-REV-04..06
describe("FIN-REV-04..06 receipts, collections and credit losses", () => {
  const B = "ar1";
  let i1: string, i2: string, i3: string, i4: string, i5: string;
  beforeAll(async () => {
    i1 = await invoice(B, "C-ONE", "2026-09-01", "S-1", 10_000);
    i2 = await invoice(B, "C-ONE", "2026-09-05", "S-2", 4_000);
    i3 = await invoice(B, "C-ONE", "2026-09-10", "S-3", 6_000);
    i4 = await invoice(B, "C-ONE", "2026-09-15", "S-4", 2_500);
    i5 = await invoice(B, "C-TWO", "2026-03-01", "T-1", 50_000);
    await cell.settle();
  });
  const id = (j: string, p = "C-ONE") => itemOf(j, "DEBTORS", p);

  it("FIN-REV-04 ₹9,800 against ₹10,000 without support leaves a ₹200 residual open", async () => {
    await planCommit(B, "allocate_receipt", { partyId: "C-ONE", amount: "9800", date: "2026-10-05", reference: "NEFT-1", allocations: [{ itemId: id(i1), amount: "9800" }] }, STAFF, TREAS);
    expect(item(await view(B, "receivable"), id(i1))).toMatchObject({ status: "partly_settled", inrOpen: R(200).toString() });
  });

  it("FIN-REV-04 with the TDS certificate the ₹200 difference clears the invoice", async () => {
    const bad = cell.ops.plan(T, B, STAFF, "allocate_receipt", { partyId: "C-ONE", amount: "1", reference: "x", differences: [{ itemId: id(i1), kind: "tds", amount: "200", evidence: "" }] });
    await expect(bad).rejects.toThrow();   // a difference needs its evidence
    // A journal-only clearing (no cash): the difference is the support.
    const p = await cell.ops.plan(T, B, STAFF, "allocate_receipt", { partyId: "C-ONE", amount: "0.01", date: "2026-10-06", reference: "TDS-Q2", differences: [{ itemId: id(i1), kind: "tds", amount: "200", evidence: "Form 16A Q2 certificate ABCD123" }] });
    expect(p.blocked, JSON.stringify(p.checks.filter((c) => !c.ok))).toBe(false);
    await cell.ops.commit(T, p.planId, TREAS, p.hash);
    await cell.settle();
    const v = await view(B, "receivable");
    expect(item(v, id(i1))).toBeUndefined();
    const s = await cell.gl.state(T, B);
    expect(s.accounts.has("TDSREC")).toBe(true);
    // The one paisa not allocated is unapplied cash held for investigation, not applied to an invoice.
    expect(v.unapplied).toContainEqual(expect.objectContaining({ partyId: "C-ONE", inr: "1", held: true }));
  });

  it("FIN-REV-05 one receipt settles three invoices with exact residuals; the rest is held unapplied", async () => {
    await planCommit(B, "allocate_receipt", { partyId: "C-ONE", amount: "12000", date: "2026-10-10", reference: "NEFT-2",
      allocations: [{ itemId: id(i2), amount: "4000" }, { itemId: id(i3), amount: "5000" }, { itemId: id(i4), amount: "1000" }] }, STAFF, TREAS);
    const v = await view(B, "receivable");
    expect(item(v, id(i2))).toBeUndefined();
    expect(item(v, id(i3))).toMatchObject({ inrOpen: R(1_000).toString() });
    expect(item(v, id(i4))).toMatchObject({ inrOpen: R(1_500).toString() });
    expect(v.unapplied.filter((u) => u.partyId === "C-ONE" && u.held).reduce((a, u) => a + BigInt(u.inr), 0n)).toBe(R(2_000) + 1n);
    // Held cash is never applied FIFO by itself; it is applied to named invoices once known.
    await planCommit(B, "apply_unapplied", { partyId: "C-ONE", date: "2026-10-12", allocations: [{ itemId: id(i3), amount: "1000" }] }, STAFF, TREAS);
    const after = await view(B, "receivable");
    expect(item(after, id(i3))).toBeUndefined();
    expect(after.unapplied.filter((u) => u.partyId === "C-ONE" && u.held).reduce((a, u) => a + BigInt(u.inr), 0n)).toBe(R(1_000) + 1n);
    const over = await cell.ops.plan(T, B, STAFF, "apply_unapplied", { partyId: "C-ONE", allocations: [{ itemId: id(i4), amount: "1500" }] });
    expect(over.blocked).toBe(true);
  });

  it("FIN-REV-05 a disputed balance stays visible; reminders need authority and respect disputes and freezes", async () => {
    await cell.subledger.dispute(T, B, STAFF, { side: "receivable", itemId: id(i4), reason: "customer says goods damaged" });
    const v = await view(B, "receivable");
    expect(item(v, id(i4))).toMatchObject({ disputed: R(1_500).toString(), inrOpen: R(1_500).toString() });
    await expect(cell.subledger.note(T, B, STAFF, { side: "receivable", partyId: "C-TWO", kind: "reminder", note: "first reminder" })).rejects.toThrow();
    await expect(cell.subledger.note(T, B, TREAS, { side: "receivable", partyId: "C-ONE", itemId: id(i4), kind: "reminder", note: "please pay" })).rejects.toThrow(/dispute/);
    const ok = await cell.subledger.note(T, B, TREAS, { side: "receivable", partyId: "C-TWO", kind: "reminder", note: "first reminder sent by email" });
    expect(ok.kind).toBe("reminder");
    await cell.subledger.note(T, B, STAFF, { side: "receivable", partyId: "C-TWO", kind: "freeze_reminders", note: "in settlement talks" });
    await expect(cell.subledger.note(T, B, TREAS, { side: "receivable", partyId: "C-TWO", kind: "reminder", note: "second reminder" })).rejects.toThrow(/frozen/);
    const promise = await cell.subledger.note(T, B, STAFF, { side: "receivable", partyId: "C-TWO", kind: "promise", note: "CFO promised by month end", amount: R(20_000).toString(), promisedFor: "2026-11-30" });
    expect(promise).toMatchObject({ kind: "promise", promisedFor: "2026-11-30" });
    expect(item(await view(B, "receivable"), id(i5, "C-TWO"))).toMatchObject({ remindersFrozen: true, inrOpen: R(50_000).toString() });
  });

  it("FIN-REV-06 the allowance follows the framework; gross, allowance and net reconcile", async () => {
    const asOf = "2026-10-31";
    const rates = { not_due: 0.5, "1-30": 2, "31-60": 5, "61-90": 10, "91-180": 25, "180+": 60 };
    const { plan } = await planCommit(B, "provide_ecl", { asOf, rates, basis: "three-year loss history, adjusted for the sector outlook" }, STAFF, CTRL);
    const d = plan.data as { gross: string; required: string; model: string };
    expect(d.model).toMatch(/Ind AS 109/);
    const v = await view(B, "receivable", asOf);
    expect(BigInt(d.gross)).toBe(BigInt(v.ageing.totals.total));
    // C-TWO's ₹50,000 invoice is 214 days past due (180+ at 60%): ₹30,000; C-ONE's ₹1,500 is 16 days past due (1-30 at 2%): ₹30.
    expect(BigInt(d.required)).toBe(R(30_000) + R(30));
    const s = await cell.gl.state(T, B);
    let eclprov = 0n; for (const j of s.journals.values()) for (const l of j.lines) if (l.accountId === "ECLPROV") eclprov += BigInt(l.amount);
    expect(-eclprov).toBe(BigInt(d.required));
    // AS (ICAI): no provision matrix, only specific provisions.
    await cell.gl.openBook(T, "ar-as", T, "company", SU, { framework: "AS (ICAI)" });
    const as = await cell.ops.plan(T, "ar-as", STAFF, "provide_ecl", { asOf, rates, basis: "matrix" });
    expect(as.checks.find((c) => /expected-loss framework/.test(c.label))).toMatchObject({ ok: false, blocking: true });
  });

  it("FIN-REV-06 the maker cannot approve a write-off; it uses the allowance first; a recovery keeps the trail", async () => {
    const p = await cell.ops.plan(T, B, STAFF, "write_off_receivable", { itemId: id(i5, "C-TWO"), date: "2026-10-31", reason: "customer in liquidation", evidence: "NCLT order 2026/431, board approval 12" });
    expect(p.blocked).toBe(false);
    await expect(cell.ops.commit(T, p.planId, STAFF, p.hash)).rejects.toThrow();
    await expect(cell.ops.commit(T, p.planId, TREAS, p.hash)).rejects.toThrow(/treasury plans only/);
    const own = await cell.ops.plan(T, B, CTRL, "write_off_receivable", { itemId: id(i5, "C-TWO"), date: "2026-10-31", reason: "customer in liquidation", evidence: "NCLT order 2026/431" });
    await expect(cell.ops.commit(T, own.planId, CTRL, own.hash)).rejects.toThrow(/maker-checker/);
    await cell.ops.commit(T, p.planId, CTRL, p.hash);
    await cell.settle();
    const s = await cell.gl.state(T, B);
    const wo = [...s.journals.values()].find((j) => j.narration.startsWith("Write-off of T-1"))!;
    // The whole allowance held (₹30,030) absorbs the loss first; the rest is a bad debt. The next measurement re-provides for C-ONE.
    expect(wo.lines.find((l) => l.accountId === "ECLPROV")).toMatchObject({ amount: R(30_030).toString() });
    expect(wo.lines.find((l) => l.accountId === "BADDEBT")).toMatchObject({ amount: R(19_970).toString() });
    expect(item(await view(B, "receivable"), id(i5, "C-TWO"))).toBeUndefined();

    await planCommit(B, "record_recovery", { itemId: id(i5, "C-TWO"), amount: "8000", date: "2026-10-31", reference: "liquidator dividend 1" }, STAFF, TREAS);
    const after = await cell.gl.state(T, B);
    expect([...after.journals.values()].some((j) => j.narration.startsWith("Write-off of T-1") && !j.reversedBy)).toBe(true);   // the write-off stands
    const rec = [...after.journals.values()].find((j) => j.lines.some((l) => l.accountId === "BDRECOV"))!;
    expect(rec.lines.find((l) => l.accountId === "BDRECOV")).toMatchObject({ amount: (-R(8_000)).toString(), dimensions: { writeoff: i5 } });
    const over = await cell.ops.plan(T, B, STAFF, "record_recovery", { itemId: id(i5, "C-TWO"), amount: "45000", reference: "too much" });
    expect(over.checks.find((c) => /not yet recovered/.test(c.label))).toMatchObject({ ok: false });
  });
});
