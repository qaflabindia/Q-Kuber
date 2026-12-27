/**
 * Finance requirements for fixed assets (CFO gate G2). Each test is named by the requirement it proves:
 *   FIN-FA-01  capex authorisation, component, custodian, location and available-for-use evidence on the register;
 *              ₹1,20,000 over 60 months with no residual depreciates ₹2,000 a month; CWIP is not depreciated before
 *              approved availability; a month is never depreciated twice
 *   FIN-FA-02  transfers, impairment (and its reversal by framework), prospective changes in estimate, partial and full
 *              disposal; ₹30,000 carrying amount sold for ₹35,000 gains ₹5,000 and removes cost and depreciation;
 *              gross cost, accumulated depreciation and carrying amount reconcile to the ledger
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuid, type Line } from "@kuber/contracts";
import type { Cell } from "@kuber/core";
import { ASSET_ACCOUNTS } from "@kuber/assets";
import { enrol, startCell } from "./helpers.ts";

const T = "fixed";
const SU = "superuser:ravi", CTRL = "controller:asha", STAFF = "staff:pia", AUD = "auditor:ana";
const clock = { value: "2026-10-31" };
let cell: Cell, stop: () => Promise<void>;
const B = "fa1";

const L = (accountId: string, amount: bigint, extra: Partial<Line> = {}): Line => ({ accountId, amount: amount.toString(), dimensions: {}, ...extra });
const R = (rupees: number) => BigInt(Math.round(rupees * 100));
async function journal(book: string, txnDate: string, narration: string, lines: Line[], voucherType = "journal") {
  const journalId = uuid();
  await cell.gl.execute(T, book, { kind: "PostJournal", journalId, txnDate, narration, voucherType, lines }, { principal: SU });
  return journalId;
}
const plan = (op: string, input: unknown, preparer = STAFF, book = B) => cell.ops.plan(T, book, preparer, op, input);
async function planCommit(op: string, input: unknown, approver = CTRL, preparer = STAFF, book = B) {
  const p = await plan(op, input, preparer, book);
  expect(p.blocked, JSON.stringify(p.checks.filter((c) => !c.ok))).toBe(false);
  const r = await cell.ops.commit(T, p.planId, approver, p.hash);
  expect(r.status).toBe("committed");
  await cell.settle();
  return p;
}
const data = <X = Record<string, unknown>>(p: { data?: unknown }) => p.data as X;
const failing = (p: { checks: { label: string; ok: boolean; blocking: boolean }[] }) => p.checks.filter((c) => !c.ok && c.blocking).map((c) => c.label);
const row = async (name: string, asOf = "2026-10-31", book = B) => (await cell.assets.view(T, book, CTRL, asOf)).rows.find((r) => r.name === name)!;
async function asset(name: string, life: number, o: { method?: "slm" | "wdv"; residual?: number; parentId?: string | null; book?: string } = {}) {
  return cell.assets.register(T, o.book ?? B, STAFF, { name, assetClass: "Plant and machinery", parentId: o.parentId ?? null, custodian: "Operations", location: "Pune plant",
    capexRef: `CAPEX/${name}`, costAccount: "PPE", method: o.method ?? "slm", usefulLifeMonths: life, residualValue: R(o.residual ?? 0).toString(), wdvRateBp: null });
}
/** A purchase on cost (or CWIP) carrying the asset's id. */
const buy = (assetId: string, date: string, amount: number, account = "PPE", book = B) =>
  journal(book, date, `Purchase for ${assetId}`, [L(account, R(amount), { dimensions: { asset: assetId } }), L("BANK", -R(amount))], "payment");
const depreciate = (period: string, assetIds?: string[]) => planCommit("run_depreciation", { period, ...(assetIds ? { assetIds } : {}) });

beforeAll(async () => {
  const f = await startCell(clock);
  cell = f.cell; stop = f.stop;
  await enrol(cell, T, [SU, CTRL, STAFF, AUD]);
  // These requirements test the second-approver control, which a workspace switches on (off by default since 28 Nov 2026).
  await cell.identity.setSettings(T, SU, { soloOwner: false, sodLimitPaise: null, requireSecondApprover: true });
  for (const [b, framework] of [[B, "Ind AS"], ["fa2", "US GAAP"]] as const) {
    await cell.gl.openBook(T, b, T, "company", SU, { framework });
    for (const id of ["PPE", "CWIP"]) await cell.gl.execute(T, b, { kind: "AddAccount", account: ASSET_ACCOUNTS[id]! }, { principal: SU });
    await journal(b, "2026-04-01", "Opening bank", [L("BANK", R(5_000_000)), L("OPENING", -R(5_000_000))], "opening");
  }
  await cell.settle();
}, 120_000);
afterAll(async () => { await stop?.(); });

// ====================================================================== FIN-FA-01
describe("FIN-FA-01 the register, availability and depreciation", () => {
  let laptops: string, plant: string;

  it("FIN-FA-01 the register keeps capex authorisation, component, custodian and location; only authorised people register", async () => {
    const a = await asset("Laptop fleet", 60);
    laptops = a.assetId;
    expect(a).toMatchObject({ capexRef: "CAPEX/Laptop fleet", custodian: "Operations", location: "Pune plant", available: null });
    const battery = await asset("Laptop batteries", 24, { parentId: laptops });
    expect(battery.parentId).toBe(laptops);
    await expect(asset("Ghost", 12, { parentId: uuid() })).rejects.toThrow(/to be a component of/);
    await expect(cell.assets.register(T, B, AUD, { name: "x", assetClass: "y z", parentId: null, custodian: null, location: null, capexRef: null, costAccount: "PPE",
      method: "slm", usefulLifeMonths: 12, residualValue: "0", wdvRateBp: null })).rejects.toThrow();
    await expect(asset("Laptop fleet", 60)).rejects.toThrow(/already registered/);
    await expect(cell.assets.register(T, B, STAFF, { name: "Bad WDV", assetClass: "Plant", parentId: null, custodian: null, location: null, capexRef: null, costAccount: "PPE",
      method: "wdv", usefulLifeMonths: 60, residualValue: "0", wdvRateBp: null })).rejects.toThrow(/needs a rate/);
  });

  it("FIN-FA-01 ₹1,20,000 over 60 months with no residual depreciates ₹2,000 a month, from availability, approved by a second person", async () => {
    await buy(laptops, "2026-04-01", 120_000);
    await cell.settle();
    expect(failing(await plan("run_depreciation", { period: "2026-06", assetIds: [laptops] }))).toContain("Something to depreciate");   // not yet available
    const own = await plan("capitalise_asset", { assetId: laptops, availableOn: "2026-04-01", evidence: "delivery and imaging report DR-41" }, CTRL);
    await expect(cell.ops.commit(T, own.planId, CTRL, own.hash)).rejects.toThrow(/maker-checker/);
    const cap = await planCommit("capitalise_asset", { assetId: laptops, availableOn: "2026-04-01", evidence: "delivery and imaging report DR-41" });
    expect(data(cap)).toMatchObject({ startMonth: "2026-04" });
    const d = await depreciate("2026-06", [laptops]);
    expect(data(d)).toMatchObject({ amount: R(6_000).toString(), months: ["2026-04", "2026-05", "2026-06"] });
    const r = await row("Laptop fleet", "2026-06-30");
    expect(r).toMatchObject({ status: "in_use", cost: R(120_000).toString(), accDep: R(6_000).toString(), carrying: R(114_000).toString(), lastDepreciated: "2026-06",
      nextMonth: "2026-07", nextCharge: R(2_000).toString(), availableOn: "2026-04-01", evidence: "delivery and imaging report DR-41" });
    // Never twice for a month.
    expect(failing(await plan("run_depreciation", { period: "2026-06", assetIds: [laptops] }))).toContain("Something to depreciate");
  });

  it("FIN-FA-01 capital work-in-progress is not depreciated until it is approved as available for use", async () => {
    plant = (await asset("Plant line 2", 100)).assetId;
    await buy(plant, "2026-05-10", 300_000, "CWIP");
    await buy(plant, "2026-06-20", 200_000, "CWIP");
    await cell.settle();
    const run = await depreciate("2026-07");
    expect(data<{ skipped: [string, string][] }>(run).skipped).toContainEqual(["Plant line 2", expect.stringMatching(/capital work-in-progress/)]);
    expect(data(run)).toMatchObject({ amount: R(2_000).toString(), months: ["2026-07"] });   // the laptops only
    expect(await row("Plant line 2")).toMatchObject({ status: "cwip", cwip: R(500_000).toString(), cost: "0", accDep: "0" });
    // Available mid-month: depreciation starts the month after; the CWIP moves to cost.
    await planCommit("capitalise_asset", { assetId: plant, availableOn: "2026-07-15", evidence: "commissioning certificate CC-7, trial run passed" });
    expect(await row("Plant line 2")).toMatchObject({ status: "in_use", cwip: "0", cost: R(500_000).toString() });
    expect(failing(await plan("capitalise_asset", { assetId: plant, availableOn: "2026-07-16", evidence: "again" }))).toContain("Not already available for use");
    const aug = await depreciate("2026-08", [plant]);
    expect(data(aug)).toMatchObject({ amount: R(5_000).toString(), months: ["2026-08"] });
  });

  it("FIN-FA-01 written down value reaches the residual value at the end of the life", async () => {
    const w = await asset("Forklift", 12, { method: "wdv", residual: 10_000 });
    await buy(w.assetId, "2026-04-01", 100_000);
    await cell.settle();
    await planCommit("capitalise_asset", { assetId: w.assetId, availableOn: "2026-04-01", evidence: "acceptance note" });
    const d = await depreciate("2027-03", [w.assetId]);
    expect((data<{ months: string[] }>(d)).months).toHaveLength(12);
    const r = await row("Forklift", "2027-03-31");
    expect(r).toMatchObject({ carrying: R(10_000).toString(), status: "fully_depreciated" });
    // The first month is the largest (a declining balance), not a straight line.
    const sec = (d as unknown as { sections: { rows: string[][] }[] }).sections[0]!.rows;
    expect(BigInt(sec[0]![2]!)).toBeGreaterThan(BigInt(sec[11]![2]!));
  });
});

// ====================================================================== FIN-FA-02
describe("FIN-FA-02 transfers, impairment, estimates and disposals", () => {
  it("FIN-FA-02 a transfer of custodian or location is recorded once", async () => {
    const id = (await row("Laptop fleet")).assetId;
    const t = await cell.assets.transfer(T, B, STAFF, id, { on: "2026-08-01", custodian: "Finance", location: "Mumbai office", reason: "team moved" });
    expect(t).toMatchObject({ custodian: "Finance", location: "Mumbai office" });
    expect((await cell.assets.transfer(T, B, STAFF, id, { on: "2026-08-02", custodian: "Finance", location: "Mumbai office", reason: "again" })).transfers).toHaveLength(1);
    await expect(cell.assets.transfer(T, B, AUD, id, { on: "2026-08-02", custodian: "X", location: null, reason: "no" })).rejects.toThrow();
  });

  it("FIN-FA-02 an asset with a ₹30,000 carrying amount sold for ₹35,000 gains ₹5,000, removing its cost and depreciation", async () => {
    const van = (await asset("Delivery van", 12)).assetId;
    await buy(van, "2026-04-01", 60_000);
    await cell.settle();
    await planCommit("capitalise_asset", { assetId: van, availableOn: "2026-04-01", evidence: "registration certificate" });
    await depreciate("2026-08", [van]);
    const early = await plan("dispose_asset", { assetId: van, date: "2026-10-15", proceeds: "35000", reason: "sold to dealer" });
    expect(failing(early)).toContain("Depreciation posted to 2026-09");
    await depreciate("2026-09", [van]);
    expect(await row("Delivery van", "2026-09-30")).toMatchObject({ carrying: R(30_000).toString() });
    const own = await plan("dispose_asset", { assetId: van, date: "2026-10-15", proceeds: "35000", reason: "sold to dealer" }, CTRL);
    await expect(cell.ops.commit(T, own.planId, CTRL, own.hash)).rejects.toThrow(/maker-checker/);
    const p = await planCommit("dispose_asset", { assetId: van, date: "2026-10-15", proceeds: "35000", reason: "sold to dealer" });
    expect(data(p)).toMatchObject({ cost: R(60_000).toString(), accDep: R(30_000).toString(), carrying: R(30_000).toString(), gain: R(5_000).toString() });
    expect(await row("Delivery van")).toMatchObject({ status: "disposed", cost: "0", accDep: "0", carrying: "0", nextCharge: "0" });
    const gl = await cell.gl.state(T, B);
    expect(gl.accounts.get("FAGAIN")?.nature).toBe("income");
    expect(failing(await plan("dispose_asset", { assetId: van, date: "2026-10-20", reason: "again" }))).toContain("The asset is held");
  });

  it("FIN-FA-02 a partial retirement removes its share; the rest depreciates over the remaining life", async () => {
    const f = (await asset("Office furniture", 50)).assetId;
    await buy(f, "2026-04-01", 100_000);
    await cell.settle();
    await planCommit("capitalise_asset", { assetId: f, availableOn: "2026-04-01", evidence: "installation sign-off" });
    await depreciate("2026-09", [f]);   // 6 × ₹2,000
    const p = await planCommit("dispose_asset", { assetId: f, date: "2026-10-01", portionPercent: 50, reason: "half scrapped after flooding" });
    expect(data(p)).toMatchObject({ cost: R(50_000).toString(), accDep: R(6_000).toString(), carrying: R(44_000).toString(), gain: (-R(44_000)).toString() });
    expect(await row("Office furniture")).toMatchObject({ status: "partly_disposed", heldBp: 5_000, cost: R(50_000).toString(), carrying: R(44_000).toString() });
    const oct = await depreciate("2026-10", [f]);
    expect(data(oct)).toMatchObject({ amount: R(1_000).toString() });   // ₹44,000 over the 44 months left
  });

  it("FIN-FA-02 impairment is spread over the remaining life; a change in estimate applies prospectively only", async () => {
    const sv = (await asset("Server cluster", 48)).assetId;
    await buy(sv, "2026-04-01", 240_000);
    await cell.settle();
    await planCommit("capitalise_asset", { assetId: sv, availableOn: "2026-04-01", evidence: "go-live report" });
    await depreciate("2026-09", [sv]);   // 6 × ₹5,000
    await planCommit("impair_asset", { assetId: sv, amount: "21000", date: "2026-10-01", reason: "recoverable amount ₹1,89,000 (value in use) after a product line closed" });
    expect(await row("Server cluster")).toMatchObject({ accImp: R(21_000).toString(), carrying: R(189_000).toString(), nextCharge: R(4_500).toString() });
    expect(failing(await plan("impair_asset", { assetId: sv, amount: "30000", reversal: true, date: "2026-10-02", reason: "recovered" }))).toContain("No more than the impairment recognised");
    await depreciate("2026-10", [sv]);
    expect(failing(await plan("change_asset_estimate", { assetId: sv, effectiveFrom: "2026-10", remainingLifeMonths: 20, residualValue: "9000", reason: "refresh earlier" })))
      .toContain("Prospective: after the last month depreciated");
    await planCommit("change_asset_estimate", { assetId: sv, effectiveFrom: "2026-11", remainingLifeMonths: 20, residualValue: "9000", reason: "hardware refresh planned for mid-2028" });
    const r = await row("Server cluster");
    expect(r, JSON.stringify(r)).toMatchObject({ carrying: R(184_500).toString(), lifeMonths: 20, nextCharge: R(8_775).toString() });   // (₹1,84,500 − ₹9,000) / 20
  });

  it("FIN-FA-02 US GAAP does not allow reversing an impairment", async () => {
    const x = (await asset("Kiln", 24, { book: "fa2" })).assetId;
    await buy(x, "2026-04-01", 48_000, "PPE", "fa2");
    await cell.settle();
    await planCommit("capitalise_asset", { assetId: x, availableOn: "2026-04-01", evidence: "commissioning" }, CTRL, STAFF, "fa2");
    await planCommit("run_depreciation", { period: "2026-09" }, CTRL, STAFF, "fa2");
    await planCommit("impair_asset", { assetId: x, amount: "6000", date: "2026-10-01", reason: "kiln damaged" }, CTRL, STAFF, "fa2");
    expect(failing(await plan("impair_asset", { assetId: x, amount: "1000", reversal: true, date: "2026-10-05", reason: "repaired" }, STAFF, "fa2")))
      .toContain("The framework allows reversing an impairment");
  });

  it("FIN-FA-02 gross cost, accumulated depreciation and carrying amount reconcile to the ledger", async () => {
    // A cost posted to PPE without an asset id is shown as unallocated, not absorbed.
    await journal(B, "2026-10-20", "Untagged asset purchase", [L("PPE", R(7_000)), L("BANK", -R(7_000))], "payment");
    await cell.settle();
    const v = await cell.assets.view(T, B, CTRL, "2026-10-31");
    for (const t of v.tie) expect(t.difference).toBe("0");
    expect(v.tie.find((t) => t.category === "cost")).toMatchObject({ unallocated: R(7_000).toString() });
    const m = await cell.assets.movement(T, B, CTRL, "2026-04-01", "2026-10-31");
    expect([m.cost.ties, m.accDep.ties, m.accImp.ties, m.cwip.ties]).toEqual([true, true, true, true]);
    expect(m.cwip).toMatchObject({ additions: R(500_000).toString(), capitalised: (-R(500_000)).toString(), closing: "0" });
    expect(m.cost).toMatchObject({ capitalised: R(500_000).toString(), disposals: (-R(110_000)).toString() });
    expect(m.accDep.disposals).toBe((-R(36_000)).toString());
    expect(BigInt(m.carrying.closing)).toBe(BigInt(v.totals.carrying) + BigInt(v.totals.cwip) + R(7_000));
  });
});
