/**
 * Finished goods (FIN-INV-03 manufacturing, laksh 3 November 2026): a bill of materials per finished good, versioned and
 * effective-dated, and production runs that consume components at cost through work in progress, absorb conversion
 * cost, take by-products at net realisable value and receive the finished goods at the rest.
 *
 *   Steel (FIFO): 100 kg at ₹50 and 100 kg at ₹60. Paint (weighted average): 10 L at ₹200. Scrap: a by-product.
 *   Bill v1: 10 cabinets need 50 kg steel and 2 L paint, ₹1,000 conversion, and give 5 kg scrap (NRV ₹10/kg).
 *   Make 20 cabinets using 110 kg steel (10 kg over the bill): steel ₹5,000 + ₹600, paint ₹800, conversion ₹2,000,
 *   scrap ₹100 → cabinets ₹8,300 (₹415 each). Work in progress nets to nil; inventory ties to the GL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuid, type Line } from "@kuber/contracts";
import type { Cell } from "@kuber/core";
import { enrol, startCell } from "./helpers.ts";

const T = "prod", B = "mf1";
const SU = "superuser:ravi", CTRL = "controller:asha", STAFF = "staff:pia", AUD = "auditor:ana";
const clock = { value: "2026-10-31" };
let cell: Cell, stop: () => Promise<void>;
const R = (rupees: number) => BigInt(Math.round(rupees * 100)).toString();
const N = (rupees: number) => (-BigInt(Math.round(rupees * 100))).toString();
const failing = (p: { checks: { label: string; ok: boolean; blocking: boolean }[] }) => p.checks.filter((c) => !c.ok && c.blocking).map((c) => c.label);
const plan = (op: string, input: unknown, preparer = STAFF) => cell.ops.plan(T, B, preparer, op, input);
async function planCommit(op: string, input: unknown, preparer = STAFF, approver = CTRL) {
  const p = await plan(op, input, preparer);
  expect(p.blocked, JSON.stringify(p.checks.filter((c) => !c.ok))).toBe(false);
  expect((await cell.ops.commit(T, p.planId, approver, p.hash)).status).toBe("committed");
  await cell.settle();
  return p;
}
const data = <X = Record<string, any>>(p: { data?: unknown }) => p.data as X;
const view = (asOf = "2026-10-31") => cell.stock.view(T, B, AUD, asOf);
const balance = async (accountId: string) => {
  let v = 0n;
  for (const j of (await cell.gl.state(T, B)).journals.values()) for (const l of j.lines) if (l.accountId === accountId) v += BigInt(l.amount);
  return v.toString();
};
const item = (name: string, method: "fifo" | "wavg", category: "raw_material" | "finished_goods" | "other", baseUnit = "nos") =>
  cell.stock.setItem(T, B, STAFF, { name, baseUnit, units: [], method, inventoryAccount: "INVENTORY", cogsAccount: "COGS", batchTracked: false, category, active: true });
let STEEL = "", PAINT = "", SCRAP = "", CABINET = "", BOM = "";

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  await enrol(cell, T, [SU, CTRL, STAFF, AUD]);
  await cell.gl.openBook(T, B, T, "company", SU, { framework: "Ind AS" });
  await cell.gl.execute(T, B, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-04-01", narration: "Capital", voucherType: "journal",
    lines: [{ accountId: "BANK", amount: R(1_000_000), dimensions: {} }, { accountId: "CAPITAL", amount: N(1_000_000), dimensions: {} }] as Line[] }, { principal: SU });
  await cell.stock.setLocation(T, B, STAFF, { locationId: "PLANT", name: "Plant floor", active: true });
  STEEL = (await item("Steel sheet", "fifo", "raw_material", "kg")).itemId;
  PAINT = (await item("Paint", "wavg", "raw_material", "L")).itemId;
  SCRAP = (await item("Steel scrap", "fifo", "other", "kg")).itemId;
  CABINET = (await item("Steel cabinet", "fifo", "finished_goods")).itemId;
  await cell.settle();
  const rec = (itemId: string, qty: string, value: number, date: string) => planCommit("receive_stock", { itemId, qty, location: "PLANT", value: String(value), date, creditAccount: "GRNI" });
  await rec(STEEL, "100", 5_000, "2026-10-01");
  await rec(STEEL, "100", 6_000, "2026-10-02");
  await rec(PAINT, "10", 2_000, "2026-10-01");
}, 120_000);
afterAll(async () => { await stop?.(); });

describe("FIN-INV-03 bills of materials", () => {
  it("FIN-INV-03 a bill makes a finished good from distinct components, and each save is a new version", async () => {
    await expect(cell.stock.setBom(T, B, STAFF, { outputItemId: STEEL, outputQty: "1", effectiveFrom: "2026-10-01", components: [{ itemId: PAINT, qty: "1" }], conversionCost: "0" }))
      .rejects.toThrow(/finished good/);
    await expect(cell.stock.setBom(T, B, STAFF, { outputItemId: CABINET, outputQty: "10", effectiveFrom: "2026-10-01", components: [{ itemId: STEEL, qty: "5" }, { itemId: STEEL, qty: "1" }], conversionCost: "0" }))
      .rejects.toThrow(/twice/);
    await expect(cell.stock.setBom(T, B, AUD, { outputItemId: CABINET, outputQty: "10", effectiveFrom: "2026-10-01", components: [{ itemId: STEEL, qty: "5" }], conversionCost: "0" }))
      .rejects.toThrow(/may not stock.manage/);
    const v1 = await cell.stock.setBom(T, B, STAFF, { outputItemId: CABINET, outputQty: "10", effectiveFrom: "2026-10-01",
      components: [{ itemId: STEEL, qty: "50" }, { itemId: PAINT, qty: "2" }], byProducts: [{ itemId: SCRAP, qty: "5", nrvPerUnit: R(10) }], conversionCost: R(1_000) });
    BOM = v1.bomId;
    expect(v1.version).toBe(1);
    // v2 from November doubles the conversion cost; October production still uses v1.
    const v2 = await cell.stock.setBom(T, B, STAFF, { bomId: BOM, outputItemId: CABINET, outputQty: "10", effectiveFrom: "2026-11-01",
      components: [{ itemId: STEEL, qty: "50" }, { itemId: PAINT, qty: "2" }], byProducts: [{ itemId: SCRAP, qty: "5", nrvPerUnit: R(10) }], conversionCost: R(2_000) });
    expect(v2.version).toBe(2);
    expect((await view()).boms[0]).toMatchObject({ version: 1, outputName: "Steel cabinet", versions: 2 });
  });
});

describe("FIN-INV-03 production into finished goods", () => {
  it("FIN-INV-03 production consumes components at cost, absorbs conversion, takes by-products at NRV and values the output at the rest", async () => {
    const p = await planCommit("record_production", { bomId: BOM, qty: "20", location: "PLANT", date: "2026-10-10", actual: [{ itemId: STEEL, qty: "110" }], reference: "Job 1" });
    const d = data(p);
    expect(d).toMatchObject({ version: 1, materials: R(6_400), conversion: R(2_000), byProducts: R(100), value: R(8_300) });
    expect(d.components.find((c: { itemId: string }) => c.itemId === STEEL)).toMatchObject({ standard: "100000", actual: "110000", cost: R(5_600) });
    expect(d.components.find((c: { itemId: string }) => c.itemId === PAINT)).toMatchObject({ standard: "4000", actual: "4000", cost: R(800) });
    const v = await view();
    const by = (id: string) => v.items.find((i) => i.itemId === id)!;
    expect(by(CABINET)).toMatchObject({ qty: "20", value: R(8_300), differs: false });
    expect(by(STEEL)).toMatchObject({ qty: "90", value: R(5_400) });
    expect(by(PAINT)).toMatchObject({ qty: "6", value: R(1_200) });
    expect(by(SCRAP)).toMatchObject({ qty: "10", value: R(100) });
    expect(v.ties).toBe(true);
    expect(v.needsRevaluation).toEqual([]);
    expect(await balance("WIP")).toBe("0");
    expect(await balance("PRODABS")).toBe(N(2_000));
    expect(v.productions[0]).toMatchObject({ outputName: "Steel cabinet", qty: "20", value: R(8_300) });
    expect(v.productions[0]!.components.find((c) => c.itemId === STEEL)!.variance).toBe("10");
  });

  it("FIN-INV-03 finished goods are sold at their production cost; a run that would take a component negative is refused", async () => {
    const s = await planCommit("issue_stock", { itemId: CABINET, qty: "5", location: "PLANT", date: "2026-10-20" });
    expect(data(s).cost).toBe(R(2_075));                        // 5 × ₹415
    const big = await plan("record_production", { bomId: BOM, qty: "100", location: "PLANT", date: "2026-10-21" });
    expect(failing(big)).toContain("Enough Steel sheet at PLANT, then and later");
    const early = await plan("record_production", { bomId: BOM, qty: "1", location: "PLANT", date: "2026-09-01" }).catch((e: Error) => e);
    expect(String(early)).toMatch(/no bill of materials/);
  });

  it("FIN-INV-03 production after the new version uses its conversion cost", async () => {
    clock.value = "2026-11-05";
    const p = await planCommit("record_production", { bomId: BOM, qty: "10", location: "PLANT", date: "2026-11-05" });
    expect(data(p)).toMatchObject({ version: 2, conversion: R(2_000) });
    // Steel FIFO: 90 kg left at ₹60 → 50 kg ₹3,000; paint average ₹200 → 2 L ₹400; scrap 5 kg ₹50.
    expect(data(p).value).toBe(R(3_000 + 400 + 2_000 - 50));
    const v = await view("2026-11-30");
    expect(v.ties).toBe(true);
    clock.value = "2026-10-31";
  });
});
