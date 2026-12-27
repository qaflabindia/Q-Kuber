/**
 * Tax depreciation and deferred tax on fixed assets. Each test is named by the requirement it proves:
 *   FIN-FA-03  Income-tax Act blocks: rate on the written down value, half rate for assets put to use for less than 180
 *              days, sale proceeds deducted, additional depreciation (half carried to the next year), s.50 gain when
 *              proceeds exceed the block, s.50 loss when the block ceases; a closed year is frozen, the next opens on it
 *   FIN-FA-04  deferred tax on the difference between the books' carrying amount and the tax written down value; a
 *              deferred tax asset needs recoverability evidence; a second provision posts only the change
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuid, type Line } from "@kuber/contracts";
import type { Cell } from "@kuber/core";
import { ASSET_ACCOUNTS } from "@kuber/assets";
import { enrol, startCell } from "./helpers.ts";

const T = "taxdep";
const SU = "superuser:ravi", CTRL = "controller:asha", STAFF = "staff:pia";
const clock = { value: "2027-05-15" };
let cell: Cell, stop: () => Promise<void>;
const B = "td1";

const L = (accountId: string, amount: bigint, extra: Partial<Line> = {}): Line => ({ accountId, amount: amount.toString(), dimensions: {}, ...extra });
const R = (rupees: number) => BigInt(Math.round(rupees * 100));
async function journal(txnDate: string, narration: string, lines: Line[], voucherType = "journal") {
  await cell.gl.execute(T, B, { kind: "PostJournal", journalId: uuid(), txnDate, narration, voucherType, lines }, { principal: SU });
}
const plan = (op: string, input: unknown, preparer = STAFF) => cell.ops.plan(T, B, preparer, op, input);
async function planCommit(op: string, input: unknown, approver = CTRL, preparer = STAFF) {
  const p = await plan(op, input, preparer);
  expect(p.blocked, JSON.stringify(p.checks.filter((c) => !c.ok))).toBe(false);
  const r = await cell.ops.commit(T, p.planId, approver, p.hash);
  expect(r.status).toBe("committed");
  await cell.settle();
  return p;
}
const data = <X = Record<string, unknown>>(p: { data?: unknown }) => p.data as X;
const failing = (p: { checks: { label: string; ok: boolean; blocking: boolean }[] }) => p.checks.filter((c) => !c.ok && c.blocking).map((c) => c.label);
const blockId = (name: string) => cell.assets.state(T, B).then((s) => [...s.blocks.values()].find((b) => b.name === name)!.blockId);

/** Register, buy, put to use and (optionally) put in a block. */
async function asset(name: string, cost: number, on: string, block: string | null, eligible = false) {
  const a = await cell.assets.register(T, B, STAFF, { name, assetClass: "Plant and machinery", parentId: null, custodian: null, location: null, capexRef: null,
    costAccount: "PPE", method: "slm", usefulLifeMonths: 60, residualValue: "0", wdvRateBp: null });
  await journal(on, `Purchase of ${name}`, [L("PPE", R(cost), { dimensions: { asset: a.assetId } }), L("BANK", -R(cost))], "payment");
  await cell.settle();
  await planCommit("capitalise_asset", { assetId: a.assetId, availableOn: on, evidence: `installation report for ${name}` });
  if (block) await cell.assets.assignBlock(T, B, STAFF, { assetId: a.assetId, blockId: await blockId(block), taxCost: null, additionalEligible: eligible, reason: "nature of the asset" });
  return a.assetId;
}
const block = (name: string, ratePercent: number, openingWdv: number, additionalRatePercent?: number) =>
  planCommit("define_tax_block", { name, fromYear: 2026, ratePercent, openingWdv: String(openingWdv), source: "Income-tax Rules 1962, Appendix I", ...(additionalRatePercent ? { additionalRatePercent } : {}) });
const sched = (year: number) => cell.assets.taxSchedule(T, B, CTRL, year);
const rowOf = async (year: number, name: string) => (await sched(year)).blocks.find((b) => b.name === name)!;

let pressId: string, machineA: string;

beforeAll(async () => {
  const f = await startCell(clock);
  cell = f.cell; stop = f.stop;
  await enrol(cell, T, [SU, CTRL, STAFF]);
  await cell.gl.openBook(T, B, T, "company", SU, { framework: "Ind AS" });
  for (const id of ["PPE", "CWIP"]) await cell.gl.execute(T, B, { kind: "AddAccount", account: ASSET_ACCOUNTS[id]! }, { principal: SU });
  await journal("2025-04-01", "Opening bank", [L("BANK", R(50_000_000)), L("OPENING", -R(50_000_000))], "opening");
  await cell.settle();
}, 120_000);
afterAll(async () => { await stop?.(); });

describe("FIN-FA-03 Income-tax block depreciation", () => {
  it("FIN-FA-03 a block's rate is approved by a second person and cites its source", async () => {
    const own = await plan("define_tax_block", { name: "Plant and machinery", fromYear: 2026, ratePercent: 15, additionalRatePercent: 20, openingWdv: "1000000", source: "Income-tax Rules 1962, Appendix I, Part A, III(1)" });
    await expect(cell.ops.commit(T, own.planId, STAFF, own.hash)).rejects.toThrow();
    await block("Plant and machinery", 15, 1_000_000, 20);
    await block("Computers", 40, 0);
    await block("Furniture and fittings", 10, 50_000);
    await block("Motor vehicles", 15, 300_000);
    const s = await sched(2026);
    expect(s.blocks.map((b) => b.name)).toEqual(["Computers", "Furniture and fittings", "Motor vehicles", "Plant and machinery"]);
    expect(await rowOf(2026, "Plant and machinery")).toMatchObject({ rateBp: 1500, additionalRateBp: 2000, opening: R(1_000_000).toString() });
    // The brought-in value is fixed once defined.
    expect(failing(await plan("define_tax_block", { blockId: await blockId("Computers"), name: "Computers", fromYear: 2026, ratePercent: 40, openingWdv: "5", source: "again" })))
      .toContain("The brought-in value is set only when the block is first defined");
  });

  it("FIN-FA-03 full rate, half rate under 180 days, proceeds deducted and additional depreciation with half carried forward", async () => {
    // Bought last year (in the brought-in written down value), sold this year.
    pressId = await asset("Old press", 300_000, "2025-04-01", "Plant and machinery");
    const desks = await asset("Old desks", 80_000, "2025-04-01", "Furniture and fittings");
    const van = await asset("Old van", 400_000, "2025-04-01", "Motor vehicles");
    await planCommit("run_depreciation", { period: "2026-08", assetIds: [pressId, desks, van] });
    machineA = await asset("Machine A", 500_000, "2026-06-01", "Plant and machinery", true);   // 304 days: full rate
    await asset("Machine B", 200_000, "2026-12-15", "Plant and machinery", true);              // 107 days: half rate
    await asset("Laptops", 100_000, "2026-05-01", null);
    for (const [id, proceeds] of [[pressId, 150_000], [desks, 70_000], [van, 100_000]] as const)
      await planCommit("dispose_asset", { assetId: id, date: "2026-09-30", proceeds: String(proceeds), reason: "sold" });

    const p = await rowOf(2026, "Plant and machinery");
    expect(p).toMatchObject({ opening: R(1_000_000).toString(), additionsFull: R(500_000).toString(), additionsHalf: R(200_000).toString(), deductions: R(150_000).toString(),
      // 15% of 13,50,000 + 7.5% of 2,00,000
      depreciation: R(217_500).toString(),
      // 20% of 5,00,000 + 10% of 2,00,000; the other 10% (₹20,000) next year
      additional: R(120_000).toString(), additionalCarried: R(20_000).toString(),
      closing: R(1_212_500).toString(), shortTermGain: "0", ceased: false });
    // s.50(1): proceeds above the block's value are a short-term capital gain and the block is nil.
    expect(await rowOf(2026, "Furniture and fittings")).toMatchObject({ deductions: R(70_000).toString(), depreciation: "0", shortTermGain: R(20_000).toString(), closing: "0" });
    // s.50(2): every asset of the block has gone: what is left is a short-term capital loss.
    expect(await rowOf(2026, "Motor vehicles")).toMatchObject({ ceased: true, shortTermLoss: R(200_000).toString(), depreciation: "0", closing: "0" });
  });

  it("FIN-FA-03 a year closes after 31 March with every asset in a block; it is then frozen and the next year opens on it", async () => {
    expect(failing(await plan("close_tax_year", { year: 2027 }))).toContain("The tax year has ended");
    expect(failing(await plan("close_tax_year", { year: 2026 }))).toContain("Every asset in use is in a block");
    expect((await sched(2026)).unassigned.map((u) => u.name)).toEqual(["Laptops"]);
    const laptops = (await cell.assets.view(T, B, CTRL, "2027-03-31")).rows.find((r) => r.name === "Laptops")!.assetId;
    await cell.assets.assignBlock(T, B, STAFF, { assetId: laptops, blockId: await blockId("Computers"), taxCost: null, additionalEligible: false, reason: "computer" });
    expect(await rowOf(2026, "Computers")).toMatchObject({ additionsFull: R(100_000).toString(), depreciation: R(40_000).toString(), closing: R(60_000).toString() });

    const c = await planCommit("close_tax_year", { year: 2026 });
    expect(data<{ blocks: { depreciation: string; additional: string }[] }>(c).blocks.reduce((t, b) => t + BigInt(b.depreciation) + BigInt(b.additional), 0n)).toBe(R(217_500) + R(120_000) + R(40_000));
    const s = await sched(2026);
    expect(s).toMatchObject({ closed: true, totals: { closing: R(1_272_500).toString(), shortTermGain: R(20_000).toString(), shortTermLoss: R(200_000).toString() } });
    // Frozen: no capitalisation, disposal or block change inside it.
    expect(failing(await plan("dispose_asset", { assetId: machineA, date: "2027-01-10", proceeds: "1", reason: "sold early" }))).toContain("The tax year is open");
    await expect(cell.assets.assignBlock(T, B, STAFF, { assetId: laptops, blockId: await blockId("Plant and machinery"), taxCost: null, additionalEligible: false, reason: "moved" })).rejects.toThrow(/closed for tax/);
    expect(failing(await plan("define_tax_block", { blockId: await blockId("Computers"), name: "Computers", fromYear: 2026, ratePercent: 30, source: "x y z" }))).toContain("From a tax year that is not closed");
    expect(failing(await plan("close_tax_year", { year: 2026 }))).toContain("Not already closed");
    // 2027 opens on the closing values, with the half of additional depreciation carried in.
    expect(await rowOf(2027, "Plant and machinery")).toMatchObject({ opening: R(1_212_500).toString(), additionalCarriedIn: R(20_000).toString(),
      depreciation: R(181_875).toString(), additional: R(20_000).toString(), closing: R(1_010_625).toString() });
  });
});

describe("FIN-FA-04 deferred tax on fixed assets", () => {
  it("FIN-FA-04 the difference between carrying amount and tax written down value, at the enacted rate; an asset needs evidence; only the change is posted", async () => {
    expect(failing(await plan("provide_deferred_tax", { year: 2026, ratePercent: 25.168, rateSource: "s.115BAA" }))).toContain("Book depreciation posted to 2027-03");
    await planCommit("run_depreciation", { period: "2027-03" });
    const first = await plan("provide_deferred_tax", { year: 2026, ratePercent: 25.168, rateSource: "s.115BAA: 22% + 10% surcharge + 4% cess" });
    const d = data<{ carrying: string; taxWdv: string; difference: string; required: string; standard: string }>(first);
    const carrying = (await cell.assets.view(T, B, CTRL, "2027-03-31")).rows.filter((r) => r.status !== "disposed").reduce((t, r) => t + BigInt(r.carrying), 0n);
    expect(d).toMatchObject({ carrying: carrying.toString(), taxWdv: R(1_272_500).toString(), standard: "Ind AS 12" });
    const diff = carrying - R(1_272_500);
    expect(diff).toBeLessThan(0n);   // the tax base is higher: a deferred tax asset
    expect(BigInt(d.required)).toBe((diff * 251_680n - 500_000n) / 1_000_000n);
    expect(failing(first)).toContain("A deferred tax asset is supported by evidence of future taxable profit");

    await planCommit("provide_deferred_tax", { year: 2026, ratePercent: 25.168, rateSource: "s.115BAA", recoverability: "approved five-year plan shows taxable profits" });
    const bal = async (acc: string) => [...(await cell.gl.state(T, B)).journals.values()].filter((j) => !j.reversedBy).flatMap((j) => j.lines).filter((l) => l.accountId === acc).reduce((t, l) => t + BigInt(l.amount), 0n);
    expect(await bal("DTA")).toBe(-BigInt(d.required));
    // A new rate: only the change is posted.
    expect(failing(await plan("provide_deferred_tax", { year: 2026, ratePercent: 25.168, rateSource: "same", recoverability: "plan" }))).toContain("There is a change to post");
    const again = await planCommit("provide_deferred_tax", { year: 2026, ratePercent: 30, rateSource: "rate change", recoverability: "plan" });
    const req30 = (diff * 300_000n - 500_000n) / 1_000_000n;
    expect(data(again)).toMatchObject({ existing: (-BigInt(d.required)).toString(), change: (-req30 + BigInt(d.required)).toString() });
    expect(await bal("DTA")).toBe(-req30);
  });
});
