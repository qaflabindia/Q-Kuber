/**
 * FIN-PRC-02/04/05 purchasing: orders with quantities kept per line, goods receipts (accepted and rejected), three-way
 * matched supplier invoices with tolerances and held portions, and returns linked to the receipt, the invoice and the
 * supplier's credit note.
 *
 *   PO-1  100 widgets at ₹100, received and accepted 60, billed 50:
 *         inventories ₹6,000, GRNI credit ₹1,000 (10 accepted, not billed), the supplier ₹5,000, 40 not received.
 *         Return 15: 10 not billed clear ₹1,000 of GRNI; 5 billed are a debit note of ₹500 against the invoice.
 *   PO-2  10 widgets at ₹200 (GST 18%) and 10 gadgets at ₹50; tolerance 1% or ₹1 a unit. The invoice bills widgets at
 *         ₹201 (inside tolerance: ₹10 to price variance) and gadgets at ₹60 (outside: held until released).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuid, type Line } from "@kuber/contracts";
import type { Cell } from "@kuber/core";
import { enrol, seedRates, startCell } from "./helpers.ts";

const T = "purch", B = "co1";
const SU = "superuser:ravi", CTRL = "controller:asha", STAFF = "staff:sam", AUD = "auditor:ana";
const clock = { value: "2026-10-31" };
let cell: Cell, stop: () => Promise<void>;
const R = (rupees: number) => BigInt(Math.round(rupees * 100)).toString();
const N = (rupees: number) => (-BigInt(Math.round(rupees * 100))).toString();
const failing = (p: { checks: { label: string; ok: boolean; blocking: boolean }[] }) => p.checks.filter((c) => !c.ok && c.blocking).map((c) => c.label);
const flagged = (p: { checks: { label: string; ok: boolean; blocking: boolean }[] }) => p.checks.filter((c) => !c.ok && !c.blocking).map((c) => c.label);
const plan = (op: string, input: unknown, preparer = STAFF) => cell.ops.plan(T, B, preparer, op, input);
async function planCommit(op: string, input: unknown, preparer = STAFF, approver = CTRL) {
  const p = await plan(op, input, preparer);
  expect(p.blocked, JSON.stringify(p.checks.filter((c) => !c.ok))).toBe(false);
  expect((await cell.ops.commit(T, p.planId, approver, p.hash)).status).toBe("committed");
  await cell.settle();
  return p;
}
const data = <X = Record<string, any>>(p: { data?: unknown }) => p.data as X;
const view = () => cell.purchasing.view(T, B, AUD);
const order = async (number: string) => (await view()).orders.find((o) => o.number === number)!;
const balance = async (accountId: string, f: (l: Line) => boolean = () => true) => {
  const gl = await cell.gl.state(T, B);
  let v = 0n;
  for (const j of gl.journals.values()) for (const l of j.lines) if (l.accountId === accountId && f(l)) v += BigInt(l.amount);
  return v.toString();
};
const ofPo = (poId: string) => (l: Line) => l.dimensions?.po === poId;
const stockOf = async (itemId: string) => (await cell.stock.view(T, B, AUD, "2026-10-31")).items.find((i) => i.itemId === itemId)!;
const tol = { basis: "unit" as const, priceBp: 100, priceAbs: R(1), overReceiptBp: 500 };
const base = { partyId: "V-ACME", date: "2026-10-01", currency: "INR", creditDays: 30, freight: "0", freightAccount: null, tolerance: tol, note: null };
const line = (lineNo: number, itemId: string, qty: string, price: string, taxRateBp = 0, varianceAccount: string | null = null) =>
  ({ lineNo, itemId, description: `line ${lineNo}`, account: null, location: "W1", qty, unit: "nos", price, taxRateBp, varianceAccount });
let WIDGET = "", GADGET = "", PO1 = "", PO2 = "";

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  await enrol(cell, T, [SU, CTRL, STAFF, AUD]);
  await cell.parties.register(T, STAFF, { partyId: "V-ACME", entityId: T, kind: "vendor", name: "Acme Supplies", effectiveFrom: "2026-04-01", terms: { creditDays: 30 } });
  await cell.gl.openBook(T, B, T, "company", SU, { framework: "Ind AS" });
  await cell.gl.execute(T, B, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-04-01", narration: "Capital", voucherType: "journal",
    lines: [{ accountId: "BANK", amount: R(1_000_000), dimensions: {} }, { accountId: "CAPITAL", amount: N(1_000_000), dimensions: {} }] }, { principal: SU });
  await cell.stock.setLocation(T, B, STAFF, { locationId: "W1", name: "Main warehouse", active: true });
  const item = (name: string) => cell.stock.setItem(T, B, STAFF, { name, baseUnit: "nos", units: [], method: "fifo", inventoryAccount: "INVENTORY", cogsAccount: "COGS", batchTracked: false, category: "stock_in_trade", active: true });
  WIDGET = (await item("Widget")).itemId;
  GADGET = (await item("Gadget")).itemId;
  await cell.settle();
}, 120_000);
afterAll(async () => { await stop?.(); });

describe("FIN-PRC-02 purchase orders and receipts", () => {
  it("FIN-PRC-02 an order is approved by someone other than its preparer before goods are received against it", async () => {
    const o = await cell.purchasing.setOrder(T, B, STAFF, { ...base, number: "PO-1", lines: [line(1, WIDGET, "100", "100")] });
    PO1 = o.poId;
    expect(o.lines[0]!.qty).toBe("100000");                     // thousandths of the unit
    const early = await plan("receive_goods", { poId: PO1, date: "2026-10-02", receiver: "Gate 1", evidence: "DC-77", lines: [{ lineNo: 1, received: "10", accepted: "10" }] });
    expect(failing(early)).toContain("The order is approved");
    await expect(cell.purchasing.decideOrder(T, B, STAFF, PO1, true, "ok")).rejects.toThrow(/may not purchasing.approve/);
    const own = await cell.purchasing.setOrder(T, B, CTRL, { ...base, number: "PO-C", lines: [line(1, WIDGET, "1", "100")] });
    await expect(cell.purchasing.decideOrder(T, B, CTRL, own.poId, true, "ok")).rejects.toThrow(/maker-checker/);
    await expect(cell.purchasing.setOrder(T, B, STAFF, { ...base, number: "PO-X", lines: [line(1, "nope", "1", "1")] })).rejects.toThrow(/not a stock item/);
    await expect(cell.purchasing.setOrder(T, B, STAFF, { ...base, number: "PO-X", currency: "USD", lines: [line(1, WIDGET, "1", "1")] })).rejects.toThrow(/no approved spot rate for USD\/INR/);
    expect((await cell.purchasing.decideOrder(T, B, CTRL, PO1, true, "budget 2026-27")).status).toBe("approved");
    await expect(cell.purchasing.setOrder(T, B, STAFF, { ...base, poId: PO1, number: "PO-1", lines: [line(1, WIDGET, "200", "100")] })).rejects.toThrow(/approved/);
  });

  it("FIN-PRC-02 order 100 at ₹100, accept 60, bill 50: inventories ₹6,000, GRNI ₹1,000, the supplier ₹5,000, 40 not received", async () => {
    const self = await plan("receive_goods", { poId: PO1, date: "2026-10-03", receiver: "Gate 1", evidence: "DC-77", lines: [{ lineNo: 1, received: "60", accepted: "60" }] });
    await expect(cell.ops.commit(T, self.planId, STAFF, self.hash)).rejects.toThrow();
    const r = await planCommit("receive_goods", { poId: PO1, date: "2026-10-03", receiver: "Gate 1", evidence: "DC-77", lines: [{ lineNo: 1, received: "60", accepted: "60" }] });
    expect(data(r).value).toBe(R(6_000));
    await planCommit("match_supplier_invoice", { poId: PO1, number: "ACME/26/101", date: "2026-10-05", lines: [{ lineNo: 1, qty: "50", price: "100" }] });
    expect((await stockOf(WIDGET))).toMatchObject({ qty: "60", value: R(6_000) });
    expect(await balance("INVENTORY", ofPo(PO1))).toBe(R(6_000));
    expect(await balance("GRNI", ofPo(PO1))).toBe(N(1_000));
    expect(await balance("CREDITORS", ofPo(PO1))).toBe(N(5_000));
    const o = await order("PO-1");
    expect(o.lines[0]).toMatchObject({ ordered: "100", received: "60", accepted: "60", rejected: "0", billed: "50", held: "0", notReceived: "40", unbilled: "10", grni: R(1_000), grniExplained: true });
    const gl = await cell.gl.state(T, B), ap = [...gl.journals.values()].flatMap((j) => j.lines).find((l) => l.accountId === "CREDITORS" && l.dimensions?.po === PO1)!;
    expect(ap).toMatchObject({ partyId: "V-ACME", dimensions: { doc: "ACME/26/101", due: "2026-11-04" } });
  });

  it("FIN-PRC-02 rejected goods are recorded with the receipt and never valued; unreceived quantity is cancelled, received quantity is not", async () => {
    const o2 = await cell.purchasing.setOrder(T, B, STAFF, { ...base, number: "PO-2", lines: [line(1, WIDGET, "10", "200", 1800), line(2, GADGET, "10", "50")] });
    PO2 = o2.poId;
    await cell.purchasing.decideOrder(T, B, CTRL, PO2, true, "ok");
    const r = await planCommit("receive_goods", { poId: PO2, date: "2026-10-06", receiver: "Gate 1", evidence: "DC-80", lines: [{ lineNo: 1, received: "10.5", accepted: "10", rejected: "0.5" }, { lineNo: 2, received: "10", accepted: "10" }] });
    expect(data(r).value).toBe(R(2_500));
    expect(flagged(r)).toContain("Within the order's over-receipt tolerance");
    const l1 = (await order("PO-2")).lines[0]!;
    expect(l1).toMatchObject({ received: "10.5", accepted: "10", rejected: "0.5", grni: R(2_000) });
    await expect(cell.purchasing.cancelLine(T, B, STAFF, { poId: PO1, lineNo: 1, qty: "41", reason: "supplier short" })).rejects.toThrow(/not yet received/);
    const after = await cell.purchasing.cancelLine(T, B, STAFF, { poId: PO1, lineNo: 1, qty: "40", reason: "supplier cannot deliver the balance" });
    expect(after.lines[0]).toMatchObject({ cancelled: "40", notReceived: "0" });
  });
});

describe("FIN-PRC-04 three-way match", () => {
  it("FIN-PRC-04 over-receipt beyond tolerance and a partial bill that would consume the same receipt twice are refused", async () => {
    const over = await plan("receive_goods", { poId: PO1, date: "2026-10-07", receiver: "Gate 1", evidence: "DC-90", lines: [{ lineNo: 1, received: "5", accepted: "5" }] });
    expect(failing(over)).toContain("Over-receipt beyond tolerance is explained");
    const twice = await plan("match_supplier_invoice", { poId: PO1, number: "ACME/26/102", date: "2026-10-07", lines: [{ lineNo: 1, qty: "20", price: "100" }] });
    expect(failing(twice)).toContain("Line 1: no more than was accepted and is not yet billed");
    const dup = await plan("match_supplier_invoice", { poId: PO1, number: "ACME/26/101", date: "2026-10-07", lines: [{ lineNo: 1, qty: "5", price: "100" }] });
    expect(failing(dup)).toContain("Not already matched");
    const usd = await plan("match_supplier_invoice", { poId: PO1, number: "ACME/26/103", currency: "USD", lines: [{ lineNo: 1, qty: "5", price: "100" }] });
    expect(failing(usd)).toContain("In the order's currency");
  });

  it("FIN-PRC-04 a price inside tolerance posts its difference; a line outside is held apart, unposted, and cannot be billed again", async () => {
    const p = await planCommit("match_supplier_invoice", { poId: PO2, number: "ACME/26/201", date: "2026-10-08",
      lines: [{ lineNo: 1, qty: "10", price: "201", tax: "361.80" }, { lineNo: 2, qty: "10", price: "60" }] });
    expect(data(p)).toMatchObject({ posted: R(2_371.8), held: R(600), heldLines: [2] });
    expect(flagged(p)).toContain("Line 2 held: outside tolerance");
    const gl = await cell.gl.state(T, B), j = gl.journals.get(data(p).journalId)!;
    expect(j.lines.map((l) => [l.accountId, l.amount])).toEqual([["GRNI", R(2_000)], ["PPV", R(10)], ["GSTIN", R(361.8)], ["CREDITORS", N(2_371.8)]]);
    const o = await order("PO-2");
    expect(o.lines[1]).toMatchObject({ held: "10", billed: "0", unbilled: "0", grni: R(500), grniExplained: true });
    expect((await view()).held).toHaveLength(1);
    const again = await plan("match_supplier_invoice", { poId: PO2, number: "ACME/26/202", date: "2026-10-09", lines: [{ lineNo: 2, qty: "10", price: "50" }] });
    expect(failing(again)).toContain("Line 2: no more than was accepted and is not yet billed");
    const badTax = await plan("match_supplier_invoice", { poId: PO1, number: "ACME/26/104", date: "2026-10-09", lines: [{ lineNo: 1, qty: "10", price: "100", tax: "50" }] });
    expect(flagged(badTax)).toContain("Line 1 held: outside tolerance");
  });

  it("FIN-PRC-04 the held part is released once, with a reason, and posts its difference; GRNI for the order is then nil", async () => {
    const inv = (await view()).held[0]!;
    const self = await plan("release_held_invoice", { invoiceId: inv.invoiceId, reason: "buyer agreed the new price" });
    await expect(cell.ops.commit(T, self.planId, STAFF, self.hash)).rejects.toThrow();
    const r = await planCommit("release_held_invoice", { invoiceId: inv.invoiceId, reason: "buyer agreed the new price", date: "2026-10-10" });
    expect(data(r).amount).toBe(R(600));
    expect(await balance("GRNI", ofPo(PO2))).toBe("0");
    expect(await balance("PPV", ofPo(PO2))).toBe(R(110));
    expect(await balance("CREDITORS", ofPo(PO2))).toBe(N(2_971.8));
    expect((await view()).held).toHaveLength(0);
    expect(failing(await plan("release_held_invoice", { invoiceId: inv.invoiceId, reason: "again" }))).toContain("Something is held");
  });

  it("FIN-PRC-04 an approved price difference goes to the line's designated account; over-receipt with a reason is approved by the checker", async () => {
    const o = await cell.purchasing.setOrder(T, B, STAFF, { ...base, number: "PO-3", freight: R(300), lines: [line(1, GADGET, "20", "50", 0, "BIZEXP")] });
    await cell.purchasing.decideOrder(T, B, CTRL, o.poId, true, "ok");
    await planCommit("receive_goods", { poId: o.poId, date: "2026-10-11", receiver: "Gate 2", evidence: "DC-91", overReceiptReason: "supplier shipped a full carton; buyer accepted it",
      lines: [{ lineNo: 1, received: "24", accepted: "24" }] });
    const p = await planCommit("match_supplier_invoice", { poId: o.poId, number: "ACME/26/301", date: "2026-10-12", freight: "450",
      lines: [{ lineNo: 1, qty: "24", price: "55" }], approve: [{ lineNo: 1, reason: "price list revised from 1 October" }] });
    expect(flagged(p)).toEqual(expect.arrayContaining(["Line 1 approved outside tolerance", "Freight held: more than agreed"]));
    expect(await balance("BIZEXP", ofPo(o.poId))).toBe(R(120));
    expect(await balance("PPV", ofPo(o.poId))).toBe("0");
    expect(await balance("CREDITORS", ofPo(o.poId))).toBe(N(1_320));      // freight of ₹450 against ₹300 agreed is held
    expect((await view()).held).toHaveLength(1);
  });
});

describe("FIN-PRC-05 returns", () => {
  it("FIN-PRC-05 a return after partial billing: unbilled first against GRNI, the billed part a debit note against the invoice; no negative stock and no unexplained GRNI", async () => {
    const p = await planCommit("return_goods", { poId: PO1, lineNo: 1, qty: "15", date: "2026-10-15", reason: "damaged in transit" });
    expect(data(p).debitNote).toMatchObject({ amount: R(500) });
    expect(await balance("GRNI", ofPo(PO1))).toBe("0");
    expect(await balance("CREDITORS", ofPo(PO1))).toBe(N(4_500));
    expect(await balance("INVENTORY", ofPo(PO1))).toBe(R(4_500));
    expect(await stockOf(WIDGET)).toMatchObject({ value: R(4_500 + 2_000) });
    const o = await order("PO-1");
    expect(o.lines[0]).toMatchObject({ returned: "15", billed: "45", unbilled: "0", grni: "0", grniExplained: true });
    expect(o.returns[0]).toMatchObject({ fromUnbilled: "10000", fromBilled: "5000" });
    expect(o.returns[0]!.receipts).toHaveLength(1);
    const gl = await cell.gl.state(T, B), inv = o.invoices[0]!;
    const dn = gl.journals.get(data(p).journalId)!.lines.find((l) => l.accountId === "CREDITORS")!;
    expect(dn).toMatchObject({ amount: R(500), partyId: "V-ACME", dimensions: { bill: inv.journalId } });
    expect((await view()).creditNotesDue).toHaveLength(1);
  });

  it("FIN-PRC-05 the supplier's credit note is recorded against the debit note, for the same amount", async () => {
    const due = (await view()).creditNotesDue[0]!;
    await expect(cell.purchasing.recordCreditNote(T, B, STAFF, { returnId: due.returnId, number: "CN-9", date: "2026-10-20", amount: R(400) })).rejects.toThrow(/debit note/);
    const r = await cell.purchasing.recordCreditNote(T, B, STAFF, { returnId: due.returnId, number: "CN-9", date: "2026-10-20", amount: R(500) });
    expect(r.creditNote).toMatchObject({ number: "CN-9" });
    expect((await view()).creditNotesDue).toHaveLength(0);
  });

  it("FIN-PRC-05 consumed stock is never returned, and nothing beyond what was accepted", async () => {
    await planCommit("issue_stock", { itemId: WIDGET, qty: "50", location: "W1", date: "2026-10-16" });
    const used = await plan("return_goods", { poId: PO2, lineNo: 1, qty: "10", date: "2026-10-17", reason: "wrong grade" });
    expect(failing(used)).toContain("The goods are still in stock");
    const more = await plan("return_goods", { poId: PO1, lineNo: 1, qty: "46", date: "2026-10-17", reason: "too many" });
    expect(failing(more)).toContain("No more than was accepted and is not yet returned");
  });
});

describe("FIN-PRC-01/03 requisitions and services", () => {
  let REQ = "", PO = "";
  const budgetRow = async () => (await cell.planning.view(T, B, AUD, "2026-10-31")).rows.find((r) => r.accountId === "REPAIRS")!;
  beforeAll(async () => {
    await cell.gl.execute(T, B, { kind: "AddAccount", account: { accountId: "REPAIRS", name: "Repairs and maintenance", nature: "expense", taxonomyTag: "PL.other_expenses", isGroupAccount: false,
      isContra: false, isControl: false, isCashLike: false, requiredDims: [] } }, { principal: SU });
    const v = await cell.planning.createVersion(T, B, STAFF, { kind: "budget", name: "FY27 budget", fiscalYearFrom: "2026-04-01", fiscalYearTo: "2027-03-31", basis: "accrual", cash: false,
      control: "hard", dimension: null, revises: null, asOf: null, assumptions: null });
    await cell.planning.setLines(T, B, STAFF, v.versionId, [{ accountId: "REPAIRS", segment: null, month: "2026-10", amount: R(200_000), driver: null, owner: "Head of operations" }]);
    await cell.planning.submit(T, B, STAFF, v.versionId);
    await cell.planning.decide(T, B, CTRL, v.versionId, true, "Board approved");
  });

  it("FIN-PRC-01 a ₹1,00,000 approved requisition converted to an equal order still reserves ₹1,00,000, and no more than it can be ordered", async () => {
    const r = await cell.planning.requestSpend(T, B, STAFF, { accountId: "REPAIRS", segment: null, amount: R(100_000), date: "2026-10-01", description: "Plant maintenance, Q3", partyId: "V-ACME" });
    REQ = r.requestId;
    const svc = (lineNo: number, qty: string, price: string) => ({ lineNo, itemId: null, description: "Maintenance visit", account: "REPAIRS", location: null, qty, unit: "visit", price, taxRateBp: 0, varianceAccount: null, requisition: REQ });
    await expect(cell.purchasing.setOrder(T, B, STAFF, { ...base, number: "PO-R0", lines: [svc(1, "10", "10000")] })).rejects.toThrow(/not an approved spending request/);
    await cell.planning.decideSpend(T, B, CTRL, REQ, true, "ok");
    expect(await budgetRow()).toMatchObject({ committed: R(100_000), reserved: "0", available: R(100_000) });
    PO = (await cell.purchasing.setOrder(T, B, STAFF, { ...base, number: "PO-R1", lines: [svc(1, "10", "10000")] })).poId;
    await cell.purchasing.decideOrder(T, B, CTRL, PO, true, "ok");
    expect(await budgetRow()).toMatchObject({ committed: R(100_000), available: R(100_000) });
    await expect(cell.purchasing.setOrder(T, B, STAFF, { ...base, number: "PO-R2", lines: [svc(1, "1", "1")] })).rejects.toThrow(/approved 10000000 paise/);
    await expect(cell.purchasing.setOrder(T, B, STAFF, { ...base, number: "PO-R3", lines: [{ ...svc(1, "1", "1"), account: "BIZEXP" }] })).rejects.toThrow();
  });

  it("FIN-PRC-03 a ₹20,000 service accepted without a bill is the approved expense, accrued; the later bill moves it to the supplier without a second expense", async () => {
    await planCommit("receive_goods", { poId: PO, date: "2026-10-20", receiver: "Plant engineer", evidence: "Service report SR-14", lines: [{ lineNo: 1, received: "2", accepted: "2" }] });
    expect(await balance("REPAIRS", ofPo(PO))).toBe(R(20_000));
    expect(await balance("GRNI", ofPo(PO))).toBe(N(20_000));
    expect(await budgetRow()).toMatchObject({ actual: R(20_000), committed: R(80_000), available: R(100_000) });
    await planCommit("match_supplier_invoice", { poId: PO, number: "ACME/SRV/7", date: "2026-10-25", lines: [{ lineNo: 1, qty: "2", price: "10000" }] });
    expect(await balance("REPAIRS", ofPo(PO))).toBe(R(20_000));
    expect(await balance("GRNI", ofPo(PO))).toBe("0");
    expect(await balance("CREDITORS", ofPo(PO))).toBe(N(20_000));
    expect(await budgetRow()).toMatchObject({ actual: R(20_000), committed: R(80_000) });
  });

  it("FIN-PRC-01 cancelling the unreceived order quantity releases only the unused reservation", async () => {
    await cell.purchasing.cancelLine(T, B, STAFF, { poId: PO, lineNo: 1, qty: "8", reason: "contract ended early" });
    expect(await budgetRow()).toMatchObject({ actual: R(20_000), committed: "0", available: R(180_000) });
  });
});

describe("FIN-PRC foreign-currency orders (FIN-FX-02)", () => {
  // 100 valves at USD 10.00; USD/INR 83 on the order date, 84 at receipt, 85 on the invoice.
  let VALVE = "", PO = "";
  const line1 = () => ({ lineNo: 1, itemId: VALVE, description: "Valve 2in", account: null, location: "W1", qty: "100", unit: "nos", price: "10", taxRateBp: 0, varianceAccount: null });
  beforeAll(async () => {
    await seedRates(cell, T, [["2026-10-01", "USD", "INR", "83"], ["2026-10-05", "USD", "INR", "84"], ["2026-10-10", "USD", "INR", "85"]]);
    VALVE = (await cell.stock.setItem(T, B, STAFF, { name: "Valve", baseUnit: "nos", units: [], method: "fifo", inventoryAccount: "INVENTORY", cogsAccount: "COGS", batchTracked: false, category: "stock_in_trade", active: true })).itemId;
    await cell.settle();
  });

  it("FIN-PRC-02 a USD order keeps its date's rate from the rates table; an order dated without a rate is refused", async () => {
    await expect(cell.purchasing.setOrder(T, B, STAFF, { ...base, number: "PO-U0", date: "2026-08-01", currency: "USD", tolerance: { basis: "unit", priceBp: 100, priceAbs: "10", overReceiptBp: 0 }, lines: [line1()] }))
      .rejects.toThrow(/no approved spot rate for USD\/INR/);
    const o = await cell.purchasing.setOrder(T, B, STAFF, { ...base, number: "PO-U1", currency: "USD", tolerance: { basis: "unit", priceBp: 100, priceAbs: "10", overReceiptBp: 0 }, lines: [line1()] });
    PO = o.poId;
    expect(o.rate).toBe("83");
    await cell.purchasing.decideOrder(T, B, CTRL, PO, true, "ok");
    const late = await plan("receive_goods", { poId: PO, date: "2026-10-30", receiver: "Gate 1", evidence: "BOE-1", lines: [{ lineNo: 1, received: "100", accepted: "100" }] });
    expect(failing(late)).toContain("A USD/INR rate for 2026-10-30 in the rates table");
  });

  it("FIN-PRC-04 receipt at the receipt rate; the invoice credits the supplier in USD at its rate, the price difference and the exchange difference apart", async () => {
    await planCommit("receive_goods", { poId: PO, date: "2026-10-05", receiver: "Gate 1", evidence: "BOE-1", lines: [{ lineNo: 1, received: "100", accepted: "100" }] });
    expect(await balance("INVENTORY", ofPo(PO))).toBe(R(84_000));
    expect(await balance("GRNI", ofPo(PO))).toBe(N(84_000));
    const p = await planCommit("match_supplier_invoice", { poId: PO, number: "US-INV-9", date: "2026-10-10", lines: [{ lineNo: 1, qty: "60", price: "10.05" }] });
    const j = (await cell.gl.state(T, B)).journals.get(data(p).journalId)!;
    expect(j.lines.map((l) => [l.accountId, l.amount])).toEqual([["GRNI", R(50_400)], ["PPV", R(255)], ["FXREAL", R(600)], ["CREDITORS", N(51_255)]]);
    expect(j.lines.at(-1)!.fx).toMatchObject({ currency: "USD", amount: "-60300", rate: "85", kind: "transaction", rateType: "spot", rateDate: "2026-10-10" });
    expect(await balance("GRNI", ofPo(PO))).toBe(N(33_600));
    expect((await order("PO-U1")).lines[0]).toMatchObject({ billed: "60", unbilled: "40", grniExplained: true });
  });

  it("FIN-PRC-05 a return after partial billing: GRNI at the receipt rate, a USD debit note out of the supplier's position, price and exchange differences reversed apart", async () => {
    const p = await planCommit("return_goods", { poId: PO, lineNo: 1, qty: "50", date: "2026-10-12", reason: "wrong pressure rating" });
    expect(data(p).debitNote).toMatchObject({ amount: "10050" });
    const j = (await cell.gl.state(T, B)).journals.get(data(p).journalId)!;
    const by = (a: string) => j.lines.filter((l) => l.accountId === a).reduce((t, l) => t + BigInt(l.amount), 0n).toString();
    expect({ cr: by("CREDITORS"), grni: by("GRNI"), inv: by("INVENTORY"), ppv: by("PPV"), fx: by("FXREAL") }).toEqual({ cr: R(8_542.5), grni: R(33_600), inv: N(42_000), ppv: N(42.5), fx: N(100) });
    expect(j.lines.find((l) => l.accountId === "CREDITORS")!.fx).toMatchObject({ currency: "USD", amount: "10050", kind: "settlement" });
    expect(await balance("GRNI", ofPo(PO))).toBe("0");
    expect((await order("PO-U1")).lines[0]).toMatchObject({ returned: "50", grni: "0", grniExplained: true });
    const due = (await view()).creditNotesDue.find((c) => c.poId === PO)!;
    expect((await cell.purchasing.recordCreditNote(T, B, STAFF, { returnId: due.returnId, number: "US-CN-1", date: "2026-10-14", amount: "10050" })).creditNote).toMatchObject({ number: "US-CN-1" });
  });
});
