/**
 * FIN-PLAN-04 driver-based forecasts and their accuracy, and FIN-COST-02 variance bridges.
 *
 *   FIN-PLAN-04  drivers and management overlays kept apart; the input snapshot, assumptions and as-of date frozen;
 *                rebuilding reproduces the forecast; later actuals (even dated before the as-of date) cannot reach it;
 *                error measured by horizon with exclusions, missing actuals and months not yet ended disclosed
 *   FIN-COST-02  price, volume, mix, rate, efficiency and other by fixed formulas on an approved model; components add up
 *                to the total variance; unmapped costs stay visible; the narrative separates supported causes from
 *                hypotheses
 *
 * Forecast (as of 30 June 2026): Sales A actual ₹1,00,000, ₹1,10,000, ₹1,20,000 for April to June; run rate of 3 months
 * ₹1,10,000 a month, plus an overlay of ₹20,000 in August (trade fair order). Materials ₹40,000, ₹44,000, ₹48,000; run
 * rate ₹44,000 grown 2% a month: July ₹44,880.00, August ₹45,777.60.
 *
 * Bridge (October 2026), budget against actual:
 *   Sales A   1,000 units at ₹100 = ₹1,00,000   |  1,200 units at ₹95  = ₹1,14,000
 *   Sales B     250 units at ₹200 = ₹50,000     |    200 units at ₹210 = ₹42,000
 *   Labour    300 hours at ₹100 for 1,250 units  = ₹30,000  |  330 hours at ₹110 for 1,400 units = ₹36,300
 *   Materials ₹20,000 for 1,250 units           |  ₹23,000 for 1,400 units (no input quantities)
 *   Rent      ₹10,000                           |  ₹11,000 (not in the model: unmapped)
 *   Effects on profit: volume +₹12,000, mix −₹8,000, price −₹4,000, rate −₹3,300, efficiency +₹600, other −₹600,
 *   unmapped −₹1,000: −₹4,300 = actual profit ₹85,700 − budget profit ₹90,000.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuid, type Line } from "@kuber/contracts";
import type { Cell } from "@kuber/core";
import { enrol, startCell } from "./helpers.ts";

const T = "fcast";
const SU = "superuser:ravi", CTRL = "controller:asha", STAFF = "staff:pia", AUD = "auditor:ana";
const clock = { value: "2026-10-31" };
let cell: Cell, stop: () => Promise<void>;
const R = (rupees: number) => BigInt(Math.round(rupees * 100)).toString();
const FY = { fiscalYearFrom: "2026-04-01", fiscalYearTo: "2027-03-31" };
async function post(book: string, date: string, lines: [string, number][]) {
  await cell.gl.execute(T, book, { kind: "PostJournal", journalId: uuid(), txnDate: date, narration: "entry", voucherType: "journal",
    lines: lines.map(([accountId, amount]): Line => ({ accountId, amount: R(amount), dimensions: {} })) }, { principal: SU });
}
const sale = (book: string, date: string, account: string, v: number) => post(book, date, [["BANK", v], [account, -v]]);
const cost = (book: string, date: string, account: string, v: number) => post(book, date, [[account, v], ["BANK", -v]]);
async function openBook(book: string) {
  await cell.gl.openBook(T, book, T, "company", SU, { framework: "Ind AS" });
  for (const [id, name, nature, tag] of [["SALESA", "Sales, product A", "income", "PL.revenue"], ["SALESB", "Sales, product B", "income", "PL.revenue"],
    ["MAT", "Materials", "expense", "PL.cogs"], ["LAB", "Direct labour", "expense", "PL.employee_benefits"], ["RENT", "Rent", "expense", "PL.other_expenses"]] as const)
    await cell.gl.execute(T, book, { kind: "AddAccount", account: { accountId: id, name, nature, taxonomyTag: tag, isGroupAccount: false, isContra: false, isControl: false, isCashLike: false, requiredDims: [] } }, { principal: SU });
  await post(book, "2026-04-01", [["BANK", 1_000_000], ["CAPITAL", -1_000_000]]);
}

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  await enrol(cell, T, [SU, CTRL, STAFF, AUD]);
  await openBook("f1");
  for (const [m, a, mat] of [["04", 100_000, 40_000], ["05", 110_000, 44_000], ["06", 120_000, 48_000]] as const) {
    await sale("f1", `2026-${m}-15`, "SALESA", a);
    await cost("f1", `2026-${m}-20`, "MAT", mat);
  }
  await openBook("b1");
  await cell.settle();
}, 120_000);
afterAll(async () => { await stop?.(); });

describe("FIN-PLAN-04 driver-based forecasts and their accuracy", () => {
  const B = "f1";
  let FC = "", HASH = "";
  it("FIN-PLAN-04 drivers and overlays are kept apart; the snapshot, assumptions and as-of date are frozen with the forecast", async () => {
    const v = await cell.planning.buildForecast(T, B, STAFF, { name: "Q1 latest estimate", ...FY, asOf: "2026-06-30", dimension: null, assumptions: "No price change; Diwali demand as last year",
      drivers: [{ accountId: "SALESA", segment: null, method: "run_rate", lookbackMonths: 3, growthPct: "0", amount: "0", owner: "Head of sales", note: null },
        { accountId: "MAT", segment: null, method: "growth", lookbackMonths: 3, growthPct: "2", amount: "0", owner: "Head of operations", note: "input inflation" }],
      overlays: [{ accountId: "SALESA", segment: null, month: "2026-08", amount: R(20_000), reason: "trade fair order", owner: "CEO" }] });
    FC = v.versionId; HASH = v.forecast.linesHash;
    expect(v).toMatchObject({ kind: "forecast", control: "none", asOf: "2026-06-30", assumptions: "No price change; Diwali demand as last year", status: "draft" });
    expect(v.forecast).toMatchObject({ actual: R(330_000 + 132_000), overlay: R(20_000) });
    const line = (a: string, m: string) => v.lines.find((l) => l.accountId === a && l.month === m)!;
    expect(line("SALESA", "2026-06")).toMatchObject({ amount: R(120_000), owner: "ledger" });
    expect(line("SALESA", "2026-07").amount).toBe(R(110_000));
    expect(line("SALESA", "2026-08")).toMatchObject({ amount: R(130_000), owner: "CEO" });
    expect(line("SALESA", "2026-08").driver).toMatch(/driver 11000000 \+ overlay 2000000 \(trade fair order\)/);
    expect(line("MAT", "2026-07").amount).toBe(R(44_880));
    expect(line("MAT", "2026-08").amount).toBe(R(45_777.6));
    await expect(cell.planning.buildForecast(T, B, STAFF, { name: "Bad overlay", ...FY, asOf: "2026-06-30", dimension: null, assumptions: null,
      drivers: [{ accountId: "SALESA", segment: null, method: "run_rate", lookbackMonths: 3, growthPct: "0", amount: "0", owner: "x1", note: null }],
      overlays: [{ accountId: "SALESA", segment: null, month: "2026-06", amount: "1", reason: "too late", owner: "x1" }] })).rejects.toThrow(/an overlay is for a month after 2026-06/);
  });

  it("FIN-PLAN-04 rebuilding reproduces the forecast; later postings, even dated before the as-of date, never reach it", async () => {
    await sale(B, "2026-06-25", "SALESA", 5_000);            // posted after the build, dated before the as-of date
    await sale(B, "2026-07-15", "SALESA", 115_000);
    await cost(B, "2026-07-20", "MAT", 46_000);
    await sale(B, "2026-08-15", "SALESA", 125_000);
    await cell.settle();
    const r = await cell.planning.rebuildForecast(T, B, AUD, FC);
    expect(r).toMatchObject({ reproduced: true, snapshotMatchesLedger: true, laterPostingsDatedBefore: true });
    expect(r.changedSince).toEqual([expect.objectContaining({ accountId: "SALESA", month: "2026-06", amount: R(125_000) })]);
    const again = (await cell.planning.bridges(T, B, AUD)).forecasts.find((f) => f.versionId === FC)!;
    expect(again.linesHash).toBe(HASH);
    expect(again.actual).toBe(R(462_000));                    // the June posting made later is not in it
  });

  it("FIN-PLAN-04 error by horizon at a date reads only actuals dated by then; months not yet ended are disclosed", async () => {
    const a = await cell.planning.forecastAccuracy(T, B, AUD, "2026-07-31", [FC]);
    expect(a.horizons).toEqual([{ horizon: 1, lines: 2, inPercentage: 2, absoluteError: R(6_120), wapeBp: 380, biasBp: -380, driverOnlyWapeBp: 380 }]);
    expect(a.rows.map((x) => [x.accountId, x.month, x.forecast, x.actual])).toEqual(expect.arrayContaining([["SALESA", "2026-07", R(110_000), R(115_000)], ["MAT", "2026-07", R(44_880), R(46_000)]]));
    expect(a.disclosed).toContainEqual({ versionId: FC, accountId: null, segment: null, month: "2026-08", reason: "not yet ended at 2026-07-31" });
    expect(a.rows.some((x) => x.month === "2026-08")).toBe(false);
  });

  it("FIN-PLAN-04 the overlay's effect is measured apart; a month with no actual and an excluded line are disclosed, not dropped", async () => {
    const a = await cell.planning.forecastAccuracy(T, B, AUD, "2026-08-31", [FC]);
    const h2 = a.horizons.find((h) => h.horizon === 2)!;
    expect(h2).toMatchObject({ lines: 2, inPercentage: 1, absoluteError: R(5_000 + 45_777.6), wapeBp: 400, driverOnlyWapeBp: 1200 });
    expect(a.disclosed).toContainEqual({ versionId: FC, accountId: "MAT", segment: null, month: "2026-08", reason: "no actual: counted in absolute error, not in percentage error" });
    await cell.planning.setExclusion(T, B, STAFF, { accountId: "MAT", month: "2026-08", reason: "plant shutdown, one-off", active: true });
    const b = await cell.planning.forecastAccuracy(T, B, AUD, "2026-08-31", [FC]);
    expect(b.horizons.find((h) => h.horizon === 2)).toMatchObject({ lines: 1, absoluteError: R(5_000) });
    expect(b.disclosed).toContainEqual({ versionId: FC, accountId: "MAT", segment: null, month: "2026-08", reason: "excluded: plant shutdown, one-off" });
    expect(b.exclusions).toHaveLength(1);
  });
});

describe("FIN-COST-02 variance bridges", () => {
  const B = "b1";
  let MODEL = "", VERSION = "", RUN = "";
  beforeAll(async () => {
    const v = await cell.planning.createVersion(T, B, STAFF, { kind: "budget", name: "Budget 2026-27", ...FY, basis: "accrual", cash: false, control: "soft", dimension: null, revises: null, asOf: null, assumptions: null });
    VERSION = v.versionId;
    await cell.planning.setLines(T, B, STAFF, VERSION, [["SALESA", 100_000], ["SALESB", 50_000], ["LAB", 30_000], ["MAT", 20_000], ["RENT", 10_000]]
      .map(([accountId, amount]) => ({ accountId: accountId as string, segment: null, month: "2026-10", amount: R(amount as number), driver: null, owner: "FP&A" })));
    await cell.planning.submit(T, B, STAFF, VERSION);
    await cell.planning.decide(T, B, CTRL, VERSION, true, "approved");
    await sale(B, "2026-10-10", "SALESA", 114_000);
    await sale(B, "2026-10-12", "SALESB", 42_000);
    await cost(B, "2026-10-25", "LAB", 36_300);
    await cost(B, "2026-10-26", "MAT", 23_000);
    await cost(B, "2026-10-27", "RENT", 11_000);
    await cell.settle();
  });

  it("FIN-COST-02 a bridge runs only on an approved model, approved by someone other than its preparer", async () => {
    const m = await cell.planning.setBridgeModel(T, B, STAFF, { name: "Product margin bridge", lines: [
      { lineId: "A", label: "Product A", kind: "revenue", accounts: ["SALESA"], segment: null, family: "products", unit: "units", inputUnit: null },
      { lineId: "B", label: "Product B", kind: "revenue", accounts: ["SALESB"], segment: null, family: "products", unit: "units", inputUnit: null },
      { lineId: "LAB", label: "Direct labour", kind: "cost", accounts: ["LAB"], segment: null, family: null, unit: "units", inputUnit: "hours" },
      { lineId: "MAT", label: "Materials", kind: "cost", accounts: ["MAT"], segment: null, family: null, unit: "units", inputUnit: null }] });
    MODEL = m.modelId;
    await expect(cell.planning.runBridge(T, B, STAFF, { modelId: MODEL, versionId: VERSION, from: "2026-10-01", to: "2026-10-31", quantities: [] })).rejects.toThrow(/approved formulas/);
    await expect(cell.planning.decideBridgeModel(T, B, STAFF, MODEL, true, "mine")).rejects.toThrow();
    await expect(cell.planning.setBridgeModel(T, B, STAFF, { name: "Wrong", lines: [{ lineId: "X", label: "X", kind: "revenue", accounts: ["MAT"], segment: null, family: null, unit: null, inputUnit: null }] }))
      .rejects.toThrow(/a revenue line takes income accounts/);
    expect((await cell.planning.decideBridgeModel(T, B, CTRL, MODEL, true, "formulas as in the FP&A policy")).status).toBe("approved");
  });

  it("FIN-COST-02 price, volume, mix, rate, efficiency and other add up to the total variance; unmapped costs stay visible", async () => {
    const r = await cell.planning.runBridge(T, B, STAFF, { modelId: MODEL, versionId: VERSION, from: "2026-10-01", to: "2026-10-31", quantities: [
      { lineId: "A", budgetQty: "1000", actualQty: "1200", budgetInput: null, actualInput: null },
      { lineId: "B", budgetQty: "250", actualQty: "200", budgetInput: null, actualInput: null },
      { lineId: "LAB", budgetQty: "1250", actualQty: "1400", budgetInput: "300", actualInput: "330" },
      { lineId: "MAT", budgetQty: "1250", actualQty: "1400", budgetInput: null, actualInput: null }] });
    RUN = r.runId;
    const line = (id: string) => r.lines.find((l) => l.lineId === id)!;
    expect(line("A").components).toEqual({ volume: R(12_000), mix: R(8_000), price: R(-6_000), rate: "0", efficiency: "0", other: "0" });
    expect(line("B").components).toEqual({ volume: R(6_000), mix: R(-16_000), price: R(2_000), rate: "0", efficiency: "0", other: "0" });
    expect(line("LAB").components).toEqual({ volume: R(3_600), mix: "0", price: "0", rate: R(3_300), efficiency: R(-600), other: "0" });
    expect(line("MAT")).toMatchObject({ components: { volume: R(2_400), other: R(600) }, notes: ["no input quantities: rate and efficiency together are other (spending)"] });
    for (const l of r.lines) expect(Object.values(l.components).reduce((t, v) => t + BigInt(v), 0n)).toBe(BigInt(l.variance));
    expect(r.unmapped).toEqual([{ accountId: "RENT", name: "Rent", nature: "expense", budget: R(10_000), actual: R(11_000) }]);
    expect(r.totals).toEqual({ components: { volume: R(12_000), mix: R(-8_000), price: R(-4_000), rate: R(-3_300), efficiency: R(600), other: R(-600) }, unmapped: R(-1_000),
      budgetProfit: R(90_000), actualProfit: R(85_700), total: R(-4_300), ties: true });
  });

  it("FIN-COST-02 the narrative separates causes supported by evidence from hypotheses, and says what is unexplained", async () => {
    await cell.planning.explainBridge(T, B, STAFF, { runId: RUN, component: "price", lineId: "A", text: "5% festive discount on product A", evidence: "price circular PC-2026-10" });
    const r = await cell.planning.explainBridge(T, B, STAFF, { runId: RUN, component: "volume", lineId: null, text: "festive demand pulled forward from November", evidence: null });
    const n = (k: string) => r.narrative.find((x) => x.component === k)!;
    expect(r.narrative.map((x) => x.component)).toEqual(["volume", "mix", "price", "rate", "unmapped", "efficiency", "other"]);
    expect(n("volume")).toMatchObject({ effect: R(12_000), direction: "favourable", supported: [], hypotheses: [{ text: "festive demand pulled forward from November" }], unexplained: false });
    expect(n("price")).toMatchObject({ direction: "adverse", supported: [{ text: "5% festive discount on product A", evidence: "price circular PC-2026-10" }], hypotheses: [] });
    expect(n("mix")).toMatchObject({ unexplained: true });
    expect(n("unmapped").text).toMatch(/^Unmapped accounts: -₹1,000 adverse/);
    expect(n("volume").text).toMatch(/mostly Product A ₹12,000, Product B ₹6,000, Direct labour -₹3,600/);
  });
});
