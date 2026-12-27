/**
 * Sales invoicing with GST (FIN-REV-03, laksh 3 November 2026). The seller is registered in Karnataka (29).
 *
 *   INV/26-27/0001 to Kaveri (Karnataka, B2B): 10 widgets at ₹150.25 less ₹50 (taxable ₹1,452.50, 18%: CGST and SGST
 *                 ₹130.73 each) and installation (SAC 998729, ₹500, 18%: ₹45 + ₹45); exact ₹2,303.96, rounded ₹2,304.00.
 *                 Widgets leave stock at FIFO cost ₹1,000.
 *   INV/26-27/0002 to Mahalaxmi (Maharashtra, B2B): 5 widgets at ₹200, 12% IGST ₹120: ₹1,120.
 *   INV/26-27/0003 to a walk-in customer (unregistered): 1 widget at ₹100, 18% within Karnataka.
 *   Credit notes: 4 widgets back from Kaveri (₹581 + ₹52.29 + ₹52.29), then the rest of the invoice, which closes it to nil.
 *   Mahalaxmi's invoice is cancelled: stock comes back, the number stays.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuid, type Line } from "@kuber/contracts";
import type { Cell } from "@kuber/core";
import { docNumber, gstinValid, rateBp, taxOn } from "@kuber/sales";
import { enrol, startCell } from "./helpers.ts";

const T = "sales", B = "co1";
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
const view = () => cell.sales.view(T, B, AUD, "2026-10-01", "2026-10-31");
const balance = async (accountId: string, f: (l: Line) => boolean = () => true) => {
  let v = 0n;
  for (const j of (await cell.gl.state(T, B)).journals.values()) for (const l of j.lines) if (l.accountId === accountId && f(l)) v += BigInt(l.amount);
  return v.toString();
};
const stockOf = async (itemId: string) => (await cell.stock.view(T, B, AUD, "2026-10-31")).items.find((i) => i.itemId === itemId)!;
const SELLER = "29AAACK1234A1Z1", KAVERI = "29AABCC1111B1ZP", MAHA = "27AAACM2222C1Z1";
let WIDGET = "", INV1 = "", INV2 = "", INV3 = "";
const widgets = (qty: string, price: string, gstRate: string, discount = "0") => ({ itemId: WIDGET, description: "Widget", hsn: "84713010", qty, price, gstRate, discount, location: "W1" });

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  await enrol(cell, T, [SU, CTRL, STAFF, AUD]);
  // These requirements test the second-approver control, which a workspace switches on (off by default since 28 Nov 2026).
  await cell.identity.setSettings(T, SU, { soloOwner: false, sodLimitPaise: null, requireSecondApprover: true });
  const party = (partyId: string, name: string, gstin?: string) => cell.parties.register(T, STAFF, { partyId, entityId: T, kind: "customer", name, effectiveFrom: "2026-04-01",
    terms: { creditDays: 30 }, taxStatus: { gstRegistered: !!gstin, ...(gstin ? { gstin } : {}) } });
  await party("C-KAVERI", "Kaveri Retail", KAVERI);
  await party("C-MAHA", "Mahalaxmi Stores", MAHA);
  await party("C-WALKIN", "Walk-in customer");
  await party("C-BADGST", "Bad GSTIN Traders", "29AAACX9999X1Z1");
  await cell.gl.openBook(T, B, T, "company", SU, { framework: "Ind AS" });
  await cell.gl.execute(T, B, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-04-01", narration: "Capital", voucherType: "journal",
    lines: [{ accountId: "BANK", amount: R(1_000_000), dimensions: {} }, { accountId: "CAPITAL", amount: N(1_000_000), dimensions: {} }] as Line[] }, { principal: SU });
  await cell.stock.setLocation(T, B, STAFF, { locationId: "W1", name: "Main warehouse", active: true });
  WIDGET = (await cell.stock.setItem(T, B, STAFF, { name: "Widget", baseUnit: "nos", units: [], method: "fifo", inventoryAccount: "INVENTORY", cogsAccount: "COGS", batchTracked: false, category: "stock_in_trade", active: true })).itemId;
  await cell.settle();
  await planCommit("receive_stock", { itemId: WIDGET, qty: "100", location: "W1", value: "10000", date: "2026-10-01", creditAccount: "GRNI" });
}, 120_000);
afterAll(async () => { await stop?.(); });

describe("FIN-REV-03 GST rules", () => {
  it("FIN-REV-03 GSTIN check digit, notified rates, the CGST/SGST split and numbers of at most 16 characters", () => {
    expect(gstinValid(SELLER)).toBe(true);
    expect(gstinValid("29AAACK1234A1Z2")).toBe(false);
    expect(rateBp("18")).toBe(1800);
    expect(rateBp("0.25")).toBe(25);
    expect(rateBp("7")).toBeNull();
    expect(taxOn(145_250n, 1800, false, false)).toEqual({ cgst: 13_073n, sgst: 13_073n, igst: 0n });
    expect(taxOn(100_000n, 1200, true, false)).toEqual({ cgst: 0n, sgst: 0n, igst: 12_000n });
    expect(taxOn(100_000n, 1800, true, true)).toEqual({ cgst: 0n, sgst: 0n, igst: 0n });
    expect(docNumber("INV", "2027-03-31", 1)).toBe("INV/26-27/0001");
    expect(docNumber("INV", "2027-04-01", 12)).toBe("INV/27-28/0012");
    expect(docNumber("CN-SZ", "2026-10-01", 9999).length).toBeLessThanOrEqual(16);
  });
});

describe("FIN-REV-03 settings", () => {
  it("FIN-REV-03 the seller's GSTIN must be valid and in its state; invoices need settings first", async () => {
    const early = await plan("issue_sales_invoice", { partyId: "C-KAVERI", lines: [widgets("1", "100", "18")] }).catch((e: Error) => e);
    expect(String(early)).toMatch(/sales settings/);
    const base = { stateCode: "29", legalName: "Kaveri Components Pvt Ltd", invoicePrefix: "INV", creditNotePrefix: "CN", einvoice: true, receivableAccount: "DEBTORS", revenueAccount: "SALES", roundOff: true, hsnDigits: 4 as const };
    await expect(cell.sales.setSettings(T, B, STAFF, { ...base, gstin: "29AAACK1234A1Z2" })).rejects.toThrow(/not a valid GSTIN/);
    await expect(cell.sales.setSettings(T, B, STAFF, { ...base, gstin: SELLER, stateCode: "27" })).rejects.toThrow(/registered in state 29/);
    await expect(cell.sales.setSettings(T, B, AUD, { ...base, gstin: SELLER })).rejects.toThrow(/may not sales.manage/);
    expect((await cell.sales.setSettings(T, B, STAFF, { ...base, gstin: SELLER })).gstin).toBe(SELLER);
  });
});

describe("FIN-REV-03 sales invoices", () => {
  it("FIN-REV-03 within the state: CGST and SGST at half the rate, rounding to the rupee, stock out at cost, one journal", async () => {
    const p = await planCommit("issue_sales_invoice", { partyId: "C-KAVERI", date: "2026-10-05", reference: "PO-778",
      lines: [widgets("10", "150.25", "18", "50"), { description: "Installation", hsn: "998729", qty: "1", price: "500", gstRate: "18" }] });
    INV1 = data(p).invoiceId;
    expect(data(p)).toMatchObject({ number: "INV/26-27/0001", taxable: R(1_952.5), cgst: R(175.73), sgst: R(175.73), igst: "0", roundOff: R(0.04), total: R(2_304), cost: R(1_000), interState: false, placeOfSupply: "29" });
    expect(p.checks.find((c) => c.label.startsWith("E-invoice"))?.ok).toBe(false);
    expect(await balance("DEBTORS", (l) => l.partyId === "C-KAVERI")).toBe(R(2_304));
    expect(await balance("SALES")).toBe(N(1_452.5));
    expect(await balance("SALESSVC")).toBe(N(500));
    expect(await balance("CGSTOUT")).toBe(N(175.73));
    expect(await balance("ROUNDOFF")).toBe(N(0.04));
    expect(await balance("COGS")).toBe(R(1_000));
    expect(await stockOf(WIDGET)).toMatchObject({ qty: "90", value: R(9_000), differs: false });
  });

  it("FIN-REV-03 between states: IGST; numbers follow one another", async () => {
    const p = await planCommit("issue_sales_invoice", { partyId: "C-MAHA", date: "2026-10-06", lines: [widgets("5", "200", "12")] });
    INV2 = data(p).invoiceId;
    expect(data(p)).toMatchObject({ number: "INV/26-27/0002", taxable: R(1_000), cgst: "0", sgst: "0", igst: R(120), total: R(1_120), interState: true, placeOfSupply: "27" });
  });

  it("FIN-REV-03 an unregistered customer is taxed at the seller's state, flagged; wrong GSTIN, rate, HSN and short stock are refused", async () => {
    const p = await planCommit("issue_sales_invoice", { partyId: "C-WALKIN", date: "2026-10-07", lines: [widgets("1", "100", "18")] });
    INV3 = data(p).invoiceId;
    expect(flagged(p)).toContain("Place of supply for an unregistered customer");
    expect(data(p)).toMatchObject({ number: "INV/26-27/0003", cgst: R(9), sgst: R(9), total: R(118) });
    expect(failing(await plan("issue_sales_invoice", { partyId: "C-BADGST", lines: [widgets("1", "100", "18")] }))).toContain("The customer's GSTIN is valid");
    const bad = await plan("issue_sales_invoice", { partyId: "C-KAVERI", lines: [{ ...widgets("1", "100", "7"), hsn: "84" }, widgets("1000", "1", "18")] });
    expect(failing(bad)).toEqual(expect.arrayContaining(["Line 1: 7% is a notified GST rate", "Line 1: 84 is an HSN or SAC code of at least 4 digits",
      "Line 2: enough Widget at W1, then and later"]));
  });

  it("FIN-REV-03 two invoices prepared at once cannot take one number: the second is refused and prepared again", async () => {
    const a = await plan("issue_sales_invoice", { partyId: "C-WALKIN", date: "2026-10-08", lines: [{ description: "Service visit", hsn: "998729", qty: "1", price: "100", gstRate: "18" }] });
    const b = await plan("issue_sales_invoice", { partyId: "C-WALKIN", date: "2026-10-08", lines: [{ description: "Service visit", hsn: "998729", qty: "1", price: "200", gstRate: "18" }] });
    expect(data(a).number).toBe("INV/26-27/0004");
    expect(data(b).number).toBe("INV/26-27/0004");
    expect((await cell.ops.commit(T, a.planId, CTRL, a.hash)).status).toBe("committed");
    await expect(cell.ops.commit(T, b.planId, CTRL, b.hash)).rejects.toThrow(/taken|stale|changed/i);
    await cell.settle();
    const again = await planCommit("issue_sales_invoice", { partyId: "C-WALKIN", date: "2026-10-08", lines: [{ description: "Service visit", hsn: "998729", qty: "1", price: "200", gstRate: "18" }] });
    expect(data(again).number).toBe("INV/26-27/0005");
    const nums = (await view()).invoices.map((i) => i.seq).sort((x, y) => x - y);
    expect(nums).toEqual([1, 2, 3, 4, 5]);
  });

  it("FIN-REV-03 an invoice is approved by someone other than its preparer", async () => {
    const p = await plan("issue_sales_invoice", { partyId: "C-WALKIN", date: "2026-10-09", lines: [{ description: "Service visit", hsn: "998729", qty: "1", price: "100", gstRate: "18" }] }, CTRL);
    await expect(cell.ops.commit(T, p.planId, CTRL, p.hash)).rejects.toThrow(/maker-checker|preparer|other/i);
  });

  it("FIN-REV-03 e-invoice: a B2B document stays IRN pending until its IRN is recorded", async () => {
    let v = await view();
    expect(v.irnPending.map((x) => x.number)).toEqual(expect.arrayContaining(["INV/26-27/0001", "INV/26-27/0002"]));
    expect(v.irnPending.map((x) => x.number)).not.toContain("INV/26-27/0003");      // B2C: no IRN
    await expect(cell.sales.recordIrn(T, B, STAFF, { docId: INV1, irn: "xyz", ackNo: "1", ackDate: "2026-10-05" })).rejects.toThrow(/64 hexadecimal/);
    await cell.sales.recordIrn(T, B, STAFF, { docId: INV1, irn: "a".repeat(64), ackNo: "112610050001", ackDate: "2026-10-05" });
    v = await view();
    expect(v.invoices.find((i) => i.invoiceId === INV1)!.irnStatus).toBe("registered");
    expect(v.irnPending.map((x) => x.number)).not.toContain("INV/26-27/0001");
  });
});

describe("FIN-REV-03 credit notes and cancellation", () => {
  it("FIN-REV-03 a return credits tax at the invoice's split and puts the goods back at the cost they left at", async () => {
    const p = await planCommit("issue_credit_note", { invoiceId: "INV/26-27/0001", date: "2026-10-15", kind: "return", reason: "4 damaged in transit", lines: [{ lineNo: 1, qty: "4" }] });
    expect(data(p)).toMatchObject({ number: "CN/26-27/0001", taxable: R(581), cgst: R(52.29), sgst: R(52.29), total: R(685.58), returnedCost: R(400) });
    expect(await stockOf(WIDGET)).toMatchObject({ qty: "88", differs: false });   // 100 − 10 − 5 − 1 + 4
    const inv = (await view()).invoices.find((i) => i.invoiceId === INV1)!;
    expect(inv.open).toBe(R(2_304 - 685.58));
  });

  it("FIN-REV-03 the rest of the invoice closes it to nil, rounding included; nothing more can be credited", async () => {
    const p = await planCommit("issue_credit_note", { invoiceId: INV1, date: "2026-10-16", kind: "return", reason: "customer returned the rest", lines: [{ lineNo: 1, qty: "6" }, { lineNo: 2, amount: "500" }] });
    expect(data(p)).toMatchObject({ taxable: R(1_371.5), cgst: R(123.44), sgst: R(123.44), roundOff: R(0.04), total: R(1_618.42) });
    const inv = (await view()).invoices.find((i) => i.invoiceId === INV1)!;
    expect(inv).toMatchObject({ open: "0", status: "settled" });
    expect(await balance("CGSTOUT", (l) => l.dimensions?.salesinv === INV1)).toBe("0");
    expect(await balance("ROUNDOFF", (l) => l.dimensions?.salesinv === INV1)).toBe("0");
    const more = await plan("issue_credit_note", { invoiceId: INV1, kind: "price", reason: "again", lines: [{ lineNo: 2, amount: "1" }] });
    expect(failing(more)).toContain("Line 2: value within what is left to credit");
    const late = await plan("issue_credit_note", { invoiceId: INV3, date: "2027-12-01", kind: "price", reason: "late discount", lines: [{ lineNo: 1, amount: "10" }] });
    expect(failing(late)).toContain("Within the time allowed for a credit note (CGST Act s.34(2))");
  });

  it("FIN-REV-03 a cancelled invoice keeps its number and brings the stock back; a paid one cannot be cancelled", async () => {
    await planCommit("cancel_sales_invoice", { invoiceId: INV2, date: "2026-10-20", reason: "order withdrawn before dispatch" });
    let v = await view();
    expect(v.invoices.find((i) => i.invoiceId === INV2)).toMatchObject({ status: "cancelled", number: "INV/26-27/0002", open: "0" });
    expect(await balance("IGSTOUT")).toBe("0");
    expect(await stockOf(WIDGET)).toMatchObject({ qty: "99", value: R(9_900), differs: false });   // + 6 returned + 5 back from 0002
    // The walk-in customer pays invoice 0003; it can no longer be cancelled.
    const gl = await cell.gl.state(T, B), j3 = v.invoices.find((i) => i.invoiceId === INV3)!.journalId;
    expect(gl.journals.has(j3)).toBe(true);
    await cell.gl.execute(T, B, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-10-21", narration: "Cash received", voucherType: "receipt",
      lines: [{ accountId: "BANK", amount: R(118), dimensions: {} }, { accountId: "DEBTORS", amount: N(118), partyId: "C-WALKIN", dimensions: { bill: j3 } }] as Line[] }, { principal: SU });
    await cell.settle();
    expect(failing(await plan("cancel_sales_invoice", { invoiceId: INV3, reason: "mistake" }))).toContain("Nothing received against it");
    v = await view();
    expect(v.invoices.find((i) => i.invoiceId === INV3)!.status).toBe("settled");
  });
});

describe("FIN-REV-03 GST summary and margin", () => {
  it("FIN-REV-03 the period's outward supplies by section and HSN tie to the output tax accounts", async () => {
    const v = await view();
    expect(v.gst.b2b).toMatchObject({ count: 1, taxable: R(1_952.5) });                 // 0001 (0002 is cancelled)
    expect(v.gst.b2cs.count).toBe(3);                                                    // 0003, 0004, 0005
    expect(v.gst.creditNotes).toMatchObject({ count: 2, taxable: R(1_952.5) });
    expect(v.gst.documents.invoices).toMatchObject({ from: "INV/26-27/0001", to: "INV/26-27/0005", total: 5, cancelled: 1 });
    expect(v.gst.ties).toBe(true);
    expect(v.gst.outputTax).toBe(R(18 + 18 + 36));                                       // 0001 fully credited; 0003 ₹18; 0004 ₹18; 0005 ₹36
    const widgetHsn = v.gst.hsn.find((h) => h.hsn === "84713010" && h.rateBp === 1800)!;
    expect(widgetHsn).toMatchObject({ qty: "1", taxable: R(100) });                  // 10 − 10 returned + 1
    // The tax module's GSTR-1 working reads the same invoices from the ledger.
    const g1 = await cell.tax.compute(T, B, "GSTR-1", "2026-10") as { lines: { docNo: string | null }[] };
    expect(g1.lines.map((l) => l.docNo)).toEqual(expect.arrayContaining(["INV/26-27/0001", "INV/26-27/0003"]));
  });

  it("FIN-REV-03 gross margin by item, net of returns", async () => {
    const m = (await view()).margin.find((x) => x.itemId === WIDGET)!;
    expect(m).toMatchObject({ name: "Widget", qty: "1", revenue: R(100), cost: R(100), margin: "0" });
  });
});
