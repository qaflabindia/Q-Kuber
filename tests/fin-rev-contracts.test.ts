/**
 * Revenue contracts (FIN-REV-01/02, laksh 15 November 2026). The seller is registered in Karnataka (29).
 *
 *   AMC-1   Kaveri, annual maintenance 1 April 2026 to 31 March 2027, ₹1,20,000 straight-line, invoiced in full on 1 April
 *           (plus 18% GST). After April: revenue ₹10,000, contract liability ₹1,10,000 (CFO acceptance, excluding tax).
 *   IMPL-1  Kaveri, an implementation with two milestones (design ₹40,000, go-live ₹60,000) and a licence delivered at a
 *           point in time (₹50,000). Design is signed off before anything is billed: a contract asset of ₹40,000.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuid, type Line } from "@kuber/contracts";
import type { Cell } from "@kuber/core";
import { monthWeights } from "@kuber/sales";
import { enrol, startCell } from "./helpers.ts";

const T = "revc", B = "co1";
const SU = "superuser:ravi", CTRL = "controller:asha", STAFF = "staff:sam", AUD = "auditor:ana";
const clock = { value: "2026-04-01" };
let cell: Cell, stop: () => Promise<void>;
const R = (rupees: number) => BigInt(Math.round(rupees * 100)).toString();
const KAVERI = "29AABCC1111B1ZP";
async function planCommit(op: string, input: unknown, preparer = STAFF, approver = CTRL) {
  const p = await cell.ops.plan(T, B, preparer, op, input);
  expect(p.blocked, JSON.stringify(p.checks.filter((c) => !c.ok))).toBe(false);
  expect((await cell.ops.commit(T, p.planId, approver, p.hash)).status).toBe("committed");
  await cell.settle();
  return p;
}
const balance = async (accountId: string, f: (l: Line) => boolean = () => true) => {
  let v = 0n;
  for (const j of (await cell.gl.state(T, B)).journals.values()) for (const l of j.lines) if (l.accountId === accountId && f(l)) v += BigInt(l.amount);
  return v;
};
const of = (contract: string) => (l: Line) => l.dimensions?.contract === contract;
const contract = async (id: string, asOf: string) => (await cell.sales.contracts(T, B, AUD, asOf)).find((c) => c.contractId === id)!;

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  await enrol(cell, T, [SU, CTRL, STAFF, AUD]);
  await cell.parties.register(T, STAFF, { partyId: "C-KAVERI", entityId: T, kind: "customer", name: "Kaveri Retail", effectiveFrom: "2026-04-01",
    terms: { creditDays: 30 }, taxStatus: { gstRegistered: true, gstin: KAVERI } });
  await cell.gl.openBook(T, B, T, "company", SU, { framework: "Ind AS" });
  await cell.gl.execute(T, B, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-04-01", narration: "Capital", voucherType: "journal",
    lines: [{ accountId: "BANK", amount: R(1_000_000), dimensions: {} }, { accountId: "CAPITAL", amount: (-BigInt(R(1_000_000))).toString(), dimensions: {} }] as Line[] }, { principal: SU });
  await cell.sales.setSettings(T, B, STAFF, { gstin: "29AAACK1234A1Z1", stateCode: "29", legalName: "Q-Kuber Demo Pvt Ltd", invoicePrefix: "INV", creditNotePrefix: "CN",
    einvoice: false, receivableAccount: "DEBTORS", revenueAccount: "SALES", roundOff: true, hsnDigits: 4 });
  await cell.settle();
}, 120_000);
afterAll(async () => { await stop?.(); });

describe("FIN-REV-02 straight-line weights", () => {
  it("FIN-REV-02 equal monthly amounts: a month is one twelfth of a year whatever its days; a part month by its share of days", () => {
    expect(monthWeights("2026-04-01", "2027-03-31", "2026-04-30")).toEqual([1_000_000n, 12_000_000n]);
    expect(monthWeights("2026-04-01", "2027-03-31", "2026-03-31")).toEqual([0n, 12_000_000n]);
    expect(monthWeights("2026-04-01", "2027-03-31", "2027-06-30")).toEqual([12_000_000n, 12_000_000n]);
    expect(monthWeights("2026-04-16", "2026-05-15", "2026-04-30")[0]).toBe(500_000n);   // 15 of April's 30 days
  });
});

describe("FIN-REV-01/02 billing in advance of a 12-month service", () => {
  it("FIN-REV-01 the accounting owner records the contract and the basis; it cannot approve its own basis, and an unapproved contract earns nothing", async () => {
    await cell.sales.defineContract(T, B, STAFF, { contractId: "AMC-1", partyId: "C-KAVERI", title: "Annual maintenance 2026-27", reference: "PO-7781",
      start: "2026-04-01", end: "2027-03-31", creditLimit: null, billingTerms: "annual in advance", acceptanceTerms: null,
      basisNote: "a stand-ready service delivered evenly over the year: straight-line (Ind AS 115.B16)",
      obligations: [{ obligationId: "svc", description: "Maintenance service", price: R(120_000), revenueAccount: "SALESSVC", basis: "straight_line", start: null, end: null, milestones: [] }] });
    await expect(cell.sales.approveContract(T, B, STAFF, "AMC-1", null)).rejects.toThrow();            // staff cannot approve at all
    await expect(cell.sales.approveContract(T, B, CTRL, "NOPE", null)).rejects.toThrow(/no contract/);
    const before = await cell.ops.plan(T, B, STAFF, "recognise_contract_revenue", { asOf: "2026-04-30" });
    expect(before.checks.find((c) => /awaiting a second person/.test(c.label))).toMatchObject({ ok: false, blocking: false });
    expect(before.journals).toEqual([]);
  });

  it("FIN-REV-02 the invoice goes to the contract liability, never to revenue", async () => {
    await planCommit("issue_sales_invoice", { partyId: "C-KAVERI", date: "2026-04-01", contractId: "AMC-1",
      lines: [{ description: "Annual maintenance 2026-27", hsn: "998713", qty: "1", price: "120000", gstRate: "18" }] });
    expect(await balance("CONTRACTLIAB", of("AMC-1"))).toBe(-BigInt(R(120_000)));
    expect(await balance("SALESSVC")).toBe(0n);
    expect(await balance("CGSTOUT") + await balance("SGSTOUT")).toBe(-BigInt(R(21_600)));   // GST is due on the invoice
    expect(await balance("DEBTORS")).toBe(BigInt(R(141_600)));
  });

  it("FIN-REV-02 after one month: revenue ₹10,000 and deferred ₹1,10,000, excluding tax", async () => {
    await cell.sales.approveContract(T, B, CTRL, "AMC-1", "basis agreed: even service over the year");
    clock.value = "2026-05-02";
    await planCommit("recognise_contract_revenue", { asOf: "2026-04-30" }, STAFF, CTRL);
    expect(await balance("SALESSVC")).toBe(-BigInt(R(10_000)));
    expect(await balance("CONTRACTLIAB", of("AMC-1"))).toBe(-BigInt(R(110_000)));
    const c = await contract("AMC-1", "2026-04-30");
    expect(c).toMatchObject({ billed: R(120_000), recognised: R(10_000), liability: R(110_000), asset: "0", toRecognise: "0" });
    // Run again for the same date: nothing more is earned.
    const again = await cell.ops.plan(T, B, STAFF, "recognise_contract_revenue", { asOf: "2026-04-30" });
    expect(again.journals).toEqual([]);
    // Six months in: ₹60,000 earned in all.
    await planCommit("recognise_contract_revenue", { asOf: "2026-09-30" }, STAFF, CTRL);
    expect(await balance("SALESSVC")).toBe(-BigInt(R(60_000)));
    expect(await balance("CONTRACTLIAB", of("AMC-1"))).toBe(-BigInt(R(60_000)));
  });
});

describe("FIN-REV-01/02 milestones, point-in-time and unbilled revenue", () => {
  beforeAll(async () => {
    await cell.sales.defineContract(T, B, STAFF, { contractId: "IMPL-1", partyId: "C-KAVERI", title: "ERP connector implementation", reference: null,
      start: "2026-06-01", end: "2026-09-30", creditLimit: R(200_000), billingTerms: "on go-live", acceptanceTerms: "customer sign-off of each milestone",
      basisNote: "distinct milestones each accepted by the customer; licence transferred on delivery of the key",
      obligations: [
        { obligationId: "build", description: "Implementation", price: R(100_000), revenueAccount: "SALESSVC", basis: "milestone", start: null, end: "2026-09-30",
          milestones: [{ milestoneId: "design", description: "Design sign-off", amount: R(40_000) }, { milestoneId: "golive", description: "Go-live", amount: R(60_000) }] },
        { obligationId: "licence", description: "Connector licence", price: R(50_000), revenueAccount: "SALES", basis: "point_in_time", start: null, end: "2026-08-31", milestones: [] },
      ] });
    await cell.sales.approveContract(T, B, CTRL, "IMPL-1", null);
  });

  it("FIN-REV-01 an approved contract alone earns nothing; evidence must fit the basis", async () => {
    const p = await cell.ops.plan(T, B, STAFF, "recognise_contract_revenue", { asOf: "2026-06-30", contractIds: ["IMPL-1"] });
    expect(p.journals).toEqual([]);
    await expect(cell.sales.recordPerformance(T, B, STAFF, { contractId: "IMPL-1", obligationId: "build", milestoneId: null, kind: "acceptance", date: "2026-07-10", evidence: "email" }))
      .rejects.toThrow(/milestones/);
    await expect(cell.sales.recordPerformance(T, B, STAFF, { contractId: "AMC-1", obligationId: "svc", milestoneId: null, kind: "delivery", date: "2026-07-10", evidence: "done" }))
      .rejects.toThrow(/over time/);
  });

  it("FIN-REV-02 a signed-off milestone before any invoice is a contract asset (unbilled revenue)", async () => {
    await cell.sales.recordPerformance(T, B, STAFF, { contractId: "IMPL-1", obligationId: "build", milestoneId: "design", kind: "milestone", date: "2026-07-10", evidence: "design sign-off email from Kaveri CIO, 10 July" });
    await planCommit("recognise_contract_revenue", { asOf: "2026-07-31", contractIds: ["IMPL-1"] });
    expect(await balance("CONTRACTASSET", of("IMPL-1"))).toBe(BigInt(R(40_000)));
    expect(await balance("SALESSVC", of("IMPL-1"))).toBe(-BigInt(R(40_000)));
  });

  it("FIN-REV-01 a licence past its date with no delivery evidence goes to review, not to revenue", async () => {
    const p = await cell.ops.plan(T, B, STAFF, "recognise_contract_revenue", { asOf: "2026-09-01", contractIds: ["IMPL-1"] });
    expect(p.checks.find((c) => /go to review/.test(c.label))).toMatchObject({ ok: false, blocking: false });
    expect(p.sections.find((s) => s.title === "For review: no evidence")!.rows).toEqual([["IMPL-1", "Connector licence", expect.stringMatching(/no delivery or acceptance evidence/)]]);
    expect(p.journals).toEqual([]);   // nothing new is earned
  });

  it("FIN-REV-02 billing nets against the asset; delivery and go-live earn the rest, leaving the right liability", async () => {
    // ₹1,50,000 billed on 15 September: ₹40,000 of it was already earned (the asset), ₹1,10,000 is billed in advance.
    await planCommit("issue_sales_invoice", { partyId: "C-KAVERI", date: "2026-09-15", contractId: "IMPL-1",
      lines: [{ description: "ERP connector: implementation and licence", hsn: "998314", qty: "1", price: "150000", gstRate: "18" }] });
    await cell.sales.recordPerformance(T, B, STAFF, { contractId: "IMPL-1", obligationId: "licence", milestoneId: null, kind: "delivery", date: "2026-09-16", evidence: "licence key delivered, receipt acknowledged" });
    await planCommit("recognise_contract_revenue", { asOf: "2026-09-20", contractIds: ["IMPL-1"] });
    expect(await balance("CONTRACTASSET", of("IMPL-1"))).toBe(0n);
    expect(await balance("CONTRACTLIAB", of("IMPL-1"))).toBe(-BigInt(R(60_000)));   // go-live still to come
    expect(await balance("SALES", of("IMPL-1"))).toBe(-BigInt(R(50_000)));
    await cell.sales.recordPerformance(T, B, STAFF, { contractId: "IMPL-1", obligationId: "build", milestoneId: "golive", kind: "milestone", date: "2026-09-28", evidence: "go-live acceptance certificate" });
    await planCommit("recognise_contract_revenue", { asOf: "2026-09-30", contractIds: ["IMPL-1"] });
    expect(await balance("CONTRACTLIAB", of("IMPL-1"))).toBe(0n);
    expect(await balance("SALESSVC", of("IMPL-1"))).toBe(-BigInt(R(100_000)));
    expect(await contract("IMPL-1", "2026-09-30")).toMatchObject({ status: "complete", earned: R(150_000), billed: R(150_000) });
  });

  it("FIN-REV-02 a credit note on a contract invoice reduces what was billed, not revenue", async () => {
    const inv = (await cell.sales.view(T, B, AUD, "2026-04-01", "2026-04-30")).invoices.find((i) => i.contractId === "AMC-1")!;
    await planCommit("issue_credit_note", { invoiceId: inv.invoiceId, date: "2026-10-05", kind: "price", reason: "service credit for an outage", lines: [{ lineNo: 1, amount: "12000" }] });
    expect(await balance("SALESRET")).toBe(0n);
    expect((await contract("AMC-1", "2026-10-05")).billed).toBe(R(108_000));
  });
});
