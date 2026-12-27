/**
 * Finance requirements for stock (CFO gate G2). Each test is named by the requirement it proves:
 *   FIN-INV-01  items with unit conversions, locations, batches and ownership; receipt, issue, transfer and return
 *               valuation; negative owned stock blocked; quantity and value roll forward independently; a transfer changes
 *               location but not total inventory or profit
 *   FIN-INV-02  FIFO and weighted average: receive 10 at ₹100 and 10 at ₹120, issue 5 → FIFO ₹500 / ₹1,700, average
 *               ₹550 / ₹1,650; deterministic recosting after a backdated movement, kept as a valuation version; locked
 *               periods refused
 *   FIN-INV-03  a count difference posts once, on evidence, approved by someone else; inventory equals the GL; write-down
 *               to net realisable value (no reversal under US GAAP); manufacturing is its own module (bill of materials,
 *               tests/fin-production.test.ts)
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FINANCE_MODULES, uuid, type Line } from "@kuber/contracts";
import type { Cell } from "@kuber/core";
import { enrol, startCell } from "./helpers.ts";

const T = "stock";
const SU = "superuser:ravi", CTRL = "controller:asha", STAFF = "staff:pia", STAFF2 = "staff:raj", AUD = "auditor:ana";
const clock = { value: "2026-10-31" };
let cell: Cell, stop: () => Promise<void>;
const B = "st1";

const R = (rupees: number) => BigInt(Math.round(rupees * 100)).toString();
const plan = (op: string, input: unknown, preparer = STAFF, book = B) => cell.ops.plan(T, book, preparer, op, input);
async function planCommit(op: string, input: unknown, book = B, approver = CTRL, preparer = STAFF) {
  const p = await plan(op, input, preparer, book);
  expect(p.blocked, JSON.stringify(p.checks.filter((c) => !c.ok))).toBe(false);
  const r = await cell.ops.commit(T, p.planId, approver, p.hash);
  expect(r.status).toBe("committed");
  await cell.settle();
  return p;
}
const data = <X = Record<string, any>>(p: { data?: unknown }) => p.data as X;
const failing = (p: { checks: { label: string; ok: boolean; blocking: boolean }[] }) => p.checks.filter((c) => !c.ok && c.blocking).map((c) => c.label);
const view = (book = B, asOf = "2026-10-31") => cell.stock.view(T, book, AUD, asOf);
const item = async (name: string, book = B) => (await view(book)).items.find((i) => i.name === name)!;
async function setup(book: string, framework = "Ind AS") {
  await cell.gl.openBook(T, book, T, "company", SU, { framework });
  await cell.gl.execute(T, book, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-04-01", narration: "Opening", voucherType: "opening", lines: [
    { accountId: "BANK", amount: R(1_000_000), dimensions: {} }, { accountId: "OPENING", amount: (-BigInt(R(1_000_000))).toString(), dimensions: {} }] as Line[] }, { principal: SU });
  for (const [id, name] of [["W1", "Main warehouse"], ["W2", "Branch store"], ["W3", "Retired store"]] as const) await cell.stock.setLocation(T, book, STAFF, { locationId: id, name, active: id !== "W3" });
  await cell.settle();
}
const newItem = (book: string, name: string, method: "fifo" | "wavg", o: { batchTracked?: boolean; units?: { unit: string; factor: string }[] } = {}) =>
  cell.stock.setItem(T, book, STAFF, { name, baseUnit: "nos", units: o.units ?? [], method, inventoryAccount: "INVENTORY", cogsAccount: "COGS", batchTracked: o.batchTracked ?? false, category: "stock_in_trade", active: true });

beforeAll(async () => {
  const f = await startCell(clock);
  cell = f.cell; stop = f.stop;
  await enrol(cell, T, [SU, CTRL, STAFF, STAFF2, AUD]);
  // These requirements test the second-approver control, which a workspace switches on (off by default since 28 Nov 2026).
  await cell.identity.setSettings(T, SU, { soloOwner: false, sodLimitPaise: null, requireSecondApprover: true });
  await cell.parties.register(T, STAFF, { partyId: "V-ONE", entityId: T, kind: "vendor", name: "Vendor one", effectiveFrom: "2026-04-01", terms: { creditDays: 30 } });
  await setup(B);
}, 120_000);
afterAll(async () => { await stop?.(); });

// ====================================================================== FIN-INV-01
describe("FIN-INV-01 items, locations, movements and ownership", () => {
  let widget: string, receipt: string;
  beforeAll(async () => { widget = (await newItem(B, "Widget", "fifo", { units: [{ unit: "box", factor: "12" }] })).itemId; });

  it("FIN-INV-01 a receipt in boxes is held in the base unit at cost, posted to inventories with the item", async () => {
    const p = await planCommit("receive_stock", { itemId: widget, qty: "10", unit: "box", location: "W1", value: "12000", date: "2026-10-02", reference: "GRN-1" });
    receipt = data(p).moveId;
    const i = await item("Widget");
    expect(i).toMatchObject({ qty: "120", value: R(12_000), ledger: R(12_000), differs: false, byLocation: { W1: "120" } });
    const gl = await cell.gl.state(T, B);
    expect([...gl.journals.values()].at(-1)!.lines.map((l) => [l.accountId, l.amount, l.dimensions?.item])).toEqual([["INVENTORY", R(12_000), widget], ["GRNI", (-BigInt(R(12_000))).toString(), widget]]);
  });

  it("FIN-INV-01 a transfer changes the location but not total inventory or profit", async () => {
    const before = await cell.gl.state(T, B);
    await cell.stock.transfer(T, B, STAFF, { itemId: widget, qty: "50", unit: null, from: "W1", to: "W2", batch: null, date: "2026-10-05", reference: "STO-1" });
    const after = await cell.gl.state(T, B), i = await item("Widget");
    expect(after.seq).toBe(before.seq);    // no journal: no change in the ledger, so none in profit
    expect(i).toMatchObject({ qty: "120", value: R(12_000), byLocation: { W1: "70", W2: "50" } });
    await expect(cell.stock.transfer(T, B, STAFF, { itemId: widget, qty: "1", unit: null, from: "W1", to: "W3", batch: null, date: "2026-10-05", reference: null })).rejects.toMatchObject({ code: "no_location" });
  });

  it("FIN-INV-01 negative owned stock is blocked at the location, then and later", async () => {
    let p = await plan("issue_stock", { itemId: widget, qty: "60", location: "W2", date: "2026-10-06" });
    expect(failing(p)).toEqual(["Enough stock at the location, then and later"]);
    await planCommit("issue_stock", { itemId: widget, qty: "70", location: "W1", date: "2026-10-20" });
    // A backdated transfer out of W1 would leave the 20 October issue short.
    await expect(cell.stock.transfer(T, B, STAFF, { itemId: widget, qty: "10", unit: null, from: "W1", to: "W2", batch: null, date: "2026-10-10", reference: null })).rejects.toMatchObject({ code: "negative_stock" });
    p = await plan("issue_stock", { itemId: widget, qty: "1", location: "W1", date: "2026-10-21" });
    expect(failing(p)).toEqual(["Enough stock at the location, then and later"]);
  });

  it("FIN-INV-01 goods held for others are counted, never valued; returns go back at the cost they came in or out at", async () => {
    await planCommit("receive_stock", { itemId: widget, qty: "30", location: "W1", owned: false, date: "2026-10-22", reference: "consignment" });
    let i = await item("Widget");
    expect(i).toMatchObject({ qty: "50", heldForOthers: "30", value: R(5_000) });
    const r = await planCommit("return_stock", { ofMove: receipt, qty: "10", location: "W2", date: "2026-10-23", reason: "damaged in transit" });
    expect(data(r).value).toBe(R(1_000));
    i = await item("Widget");
    expect(i).toMatchObject({ qty: "40", value: R(4_000), ledger: R(4_000) });
  });

  it("FIN-INV-01 quantity and value roll forward independently", async () => {
    const mv = await cell.stock.movement(T, B, AUD, "2026-10-01", "2026-10-31");
    const w = mv.items.find((x) => x.name === "Widget")!;
    expect(w).toMatchObject({ opening: { qty: "0", value: "0" }, closing: { qty: "40", value: R(4_000) }, ties: true });
    expect(w.movements.receipts).toEqual({ qty: "120", value: R(12_000) });
    expect(w.movements.issues).toEqual({ qty: "-70", value: (-BigInt(R(7_000))).toString() });
    expect(w.movements.transfers).toEqual({ qty: "0", value: "0" });
  });
});

// ====================================================================== FIN-INV-02
describe("FIN-INV-02 cost formulas and recosting", () => {
  it("FIN-INV-02 receive 10 at ₹100 and 10 at ₹120, issue 5: FIFO ₹500 / ₹1,700; weighted average ₹550 / ₹1,650", async () => {
    for (const [name, method, cost, closing] of [["Bolt FIFO", "fifo", 500, 1_700], ["Bolt AVG", "wavg", 550, 1_650]] as const) {
      const id = (await newItem(B, name, method)).itemId;
      await planCommit("receive_stock", { itemId: id, qty: "10", location: "W1", value: "1000", date: "2026-10-01" });
      await planCommit("receive_stock", { itemId: id, qty: "10", location: "W1", value: "1200", date: "2026-10-02" });
      const p = await planCommit("issue_stock", { itemId: id, qty: "5", location: "W1", date: "2026-10-03" });
      expect(data(p).cost).toBe(R(cost));
      expect(await item(name)).toMatchObject({ qty: "15", value: R(closing), ledger: R(closing) });
    }
  });

  it("FIN-INV-02 a backdated receipt recosts later issues deterministically; the run is kept as a valuation version", async () => {
    const id = (await newItem(B, "Nut AVG", "wavg")).itemId;
    await planCommit("receive_stock", { itemId: id, qty: "10", location: "W1", value: "1000", date: "2026-10-05" });
    const iss = await planCommit("issue_stock", { itemId: id, qty: "5", location: "W1", date: "2026-10-10" });
    expect(data(iss).cost).toBe(R(500));
    await planCommit("receive_stock", { itemId: id, qty: "10", location: "W1", value: "1600", date: "2026-10-08" });
    let v = await view();
    expect(v.needsRevaluation).toEqual([data(iss).moveId]);
    expect(v.items.find((i) => i.itemId === id)).toMatchObject({ value: R(1_950), differs: true });
    const r = await planCommit("revalue_stock", { date: "2026-10-31" });
    expect(data(r).rows).toEqual([expect.objectContaining({ moveId: data(iss).moveId, posted: (-BigInt(R(500))).toString(), should: (-BigInt(R(650))).toString(), delta: (-BigInt(R(150))).toString() })]);
    v = await view();
    expect(v.needsRevaluation).toEqual([]);
    expect(v.items.find((i) => i.itemId === id)).toMatchObject({ value: R(1_950), ledger: R(1_950), differs: false });
    expect(v.revaluations).toHaveLength(1);
    expect(failing(await plan("revalue_stock", { date: "2026-10-31" }))).toEqual(["Something to recost"]);
  });

  it("FIN-INV-02 a movement into a locked period is refused; the cost formula of a used item cannot be switched", async () => {
    const book = "st2";
    await setup(book);
    const id = (await newItem(book, "Locked item", "fifo")).itemId;
    await cell.gl.execute(T, book, { kind: "LockPeriod", periodEnd: "2026-09-30", level: "hard" } as never, { principal: SU });
    const p = await plan("receive_stock", { itemId: id, qty: "1", location: "W1", value: "10", date: "2026-09-15" }, STAFF, book);
    expect(failing(p)).toEqual(["Ledger rules satisfied"]);
    await expect(cell.stock.transfer(T, book, STAFF, { itemId: id, qty: "1", unit: null, from: "W1", to: "W2", batch: null, date: "2026-09-20", reference: null })).rejects.toMatchObject({ code: "period_locked" });
    await planCommit("receive_stock", { itemId: id, qty: "1", location: "W1", value: "10", date: "2026-10-15" }, book);
    await expect(newItem(book, "Locked item", "wavg")).rejects.toMatchObject({ code: "method_locked" });
  });
});

// ====================================================================== FIN-INV-03
describe("FIN-INV-03 counts, write-downs and the tie to the ledger", () => {
  let id: string;
  beforeAll(async () => {
    id = (await newItem(B, "Cable", "fifo", { batchTracked: true })).itemId;
    await planCommit("receive_stock", { itemId: id, qty: "100", location: "W1", batch: "LOT-A", value: "10000", date: "2026-10-01" });
  });

  it("FIN-INV-03 a batch-tracked item needs its batch", async () => {
    expect(failing(await plan("issue_stock", { itemId: id, qty: "1", location: "W1", date: "2026-10-02" }))).toEqual(["The batch is named"]);
  });

  it("FIN-INV-03 a count difference posts once, with evidence, approved by someone other than the preparer", async () => {
    const countId = await cell.stock.count(T, B, STAFF2, { itemId: id, location: "W1", batch: "LOT-A", date: "2026-10-15", countedQty: "96", unit: null, evidence: "Count sheet CS-14, counted by Raj and Meena" });
    const own = await plan("post_count_variance", { countId }, CTRL);
    expect(data(own)).toMatchObject({ diff: "-4", value: R(400) });
    await expect(cell.ops.commit(T, own.planId, CTRL, own.hash)).rejects.toThrow(/maker-checker/);
    const r = await cell.ops.commit(T, own.planId, SU, own.hash);
    expect(r.status).toBe("committed");
    await cell.settle();
    expect(await item("Cable")).toMatchObject({ qty: "96", value: R(9_600), ledger: R(9_600) });
    expect(failing(await plan("post_count_variance", { countId }))).toContain("Not posted before");
    const v = await view();
    expect(v.ties).toBe(true);
    expect(v.totals.value).toBe(v.totals.ledger);
    expect(v.counts.find((c) => c.countId === countId)).toMatchObject({ variance: "-4", posted: { by: SU } });
  });

  it("FIN-INV-03 write-down to net realisable value and its release (not under US GAAP)", async () => {
    await planCommit("write_down_stock", { itemId: id, nrv: "8000", date: "2026-10-31", reason: "selling price fell after a competitor's launch" });
    expect(await item("Cable")).toMatchObject({ value: R(9_600), provision: R(1_600), carrying: R(8_000) });
    await planCommit("write_down_stock", { itemId: id, nrv: "9000", date: "2026-10-31", reason: "prices partly recovered" });
    expect(await item("Cable")).toMatchObject({ provision: R(600), carrying: R(9_000) });
    expect((await view()).writeDowns.map((w) => w.change)).toEqual([R(1_600), (-BigInt(R(1_000))).toString()]);

    const us = "st-us";
    await setup(us, "US GAAP");
    const u = (await newItem(us, "US item", "fifo")).itemId;
    await planCommit("receive_stock", { itemId: u, qty: "10", location: "W1", value: "1000", date: "2026-10-01" }, us);
    await planCommit("write_down_stock", { itemId: u, nrv: "600", date: "2026-10-30", reason: "obsolete" }, us);
    expect(failing(await plan("write_down_stock", { itemId: u, nrv: "900", date: "2026-10-31", reason: "recovered" }, STAFF, us))).toEqual(["The framework allows reversing a write-down"]);
  });

  it("FIN-INV-03 inventory equals the GL; manufacturing is its own module on top of stock", async () => {
    const v = await view();
    expect(v.ties).toBe(true);
    expect(v.items.every((i) => !i.differs)).toBe(true);
    const bom = FINANCE_MODULES.find((m) => m.id === "bill_of_materials")!;
    expect(bom.status).toBe("available");
    expect(bom.needs).toContain("stock");
  });
});
