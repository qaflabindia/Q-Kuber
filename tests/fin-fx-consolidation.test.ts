/**
 * FIN-FX-05: a subsidiary keeping its books in dollars is consolidated into a rupee group, translated as IAS 21.39 /
 * Ind AS 21 / ASC 830-30 / FRS 102 s.30.18 require; it is no longer excluded.
 *
 *   P  parent (INR)   capital ₹10,00,000; pays ₹9,00,000 for U on 1 April (its net assets USD 10,000 at 83 = ₹8,30,000)
 *   U  100% (USD)     capital $10,000 on 1 April (83); sales $5,000 on 15 July (84); expenses $2,000 on 10 August (85)
 *   closing rate 30 September: 86
 * U in rupees: bank $13,000 x 86 = ₹11,18,000; capital ₹8,30,000; sales ₹4,20,000; expenses ₹1,70,000; profit ₹2,50,000;
 * translation reserve ₹11,18,000 − ₹8,30,000 − ₹2,50,000 = ₹38,000 (credit), in the group's reserves.
 * Goodwill ₹70,000 at acquisition is U's asset (IAS 21.47): USD 843.37 at 83, at the closing rate 86
 *   ₹70,000 × 86 / 83 = ₹72,530.12; the ₹2,530.12 difference joins the translation reserve.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuid, type Line } from "@kuber/contracts";
import type { Cell } from "@kuber/core";
import type { Plan } from "@kuber/ops";
import { enrol, seedRates, startCell } from "./helpers.ts";

const T = "fxgroup", PE = "2026-09-30";
const SU = "superuser:meera", CTL = "controller:arun";
const R = (rupees: number) => BigInt(Math.round(rupees * 100));
const L = (accountId: string, units: number): Line => ({ accountId, amount: R(units).toString(), dimensions: {} });
let cell: Cell, stop: () => Promise<void>;
const post = (book: string, date: string, lines: Line[]) => cell.gl.execute(T, book, { kind: "PostJournal", journalId: uuid(), txnDate: date, narration: "fixture", lines }, { principal: SU });
const plan = (op: string, input: unknown) => cell.ops.plan(T, "fx-consol", CTL, op, input);
const planCommit = async (op: string, input: unknown) => {
  const p = await plan(op, input);
  expect(p.checks.filter((c) => c.blocking && !c.ok)).toEqual([]);
  expect((await cell.ops.commit(T, p.planId, SU, p.hash)).status).toBe("committed");
};
const data = <X>(p: Plan) => p.data as X;

beforeAll(async () => {
  ({ cell, stop } = await startCell({ value: "2026-10-05" }));
  await enrol(cell, T, [SU, CTL]);
  await cell.gl.openBook(T, "p-inr", "p", "company", SU, { legalEntityId: "P", framework: "Ind AS" });
  await cell.gl.openBook(T, "u-usd", "u", "company", SU, { legalEntityId: "U", framework: "Ind AS", functionalCurrency: { code: "USD", exponent: 2 } });
  await post("p-inr", "2026-04-01", [L("BANK", 1_000_000), L("CAPITAL", -1_000_000)]);
  await post("p-inr", "2026-04-01", [L("INVEST", 900_000), L("BANK", -900_000)]);
  await post("u-usd", "2026-04-01", [L("BANK", 10_000), L("CAPITAL", -10_000)]);
  await post("u-usd", "2026-07-15", [L("BANK", 5_000), L("FEES", -5_000)]);
  await post("u-usd", "2026-08-10", [L("BIZEXP", 2_000), L("BANK", -2_000)]);
  await cell.consolidation.defineGroup(T, SU, { groupId: "gx", name: "P Group", bookId: "fx-consol", parentEntityId: "P" });
  await planCommit("group_structure", { entities: [
    { entityId: "P", name: "P Ltd", bookId: "p-inr", linkedTenant: null, functionalCurrency: "INR" },
    { entityId: "U", name: "U Inc (USA)", bookId: "u-usd", linkedTenant: null, functionalCurrency: "USD" }] });
  await planCommit("group_ownership", { parentEntityId: "P", childEntityId: "U", effectiveFrom: "2026-04-01", ownershipBp: 10000, votingBp: 10000, control: "control", method: "full",
    acquisition: { date: "2026-04-01", costPaise: R(900_000).toString(), investmentAccount: "INVEST", equity: [{ accountId: "CAPITAL", amountPaise: R(830_000).toString() }] } });
  await cell.settle();
}, 120_000);
afterAll(async () => { await stop?.(); });

describe("FIN-FX-05 consolidation across functional currencies", () => {
  it("FIN-FX-05 a missing rate keeps the dollar subsidiary out of the run, naming the rate", async () => {
    const run = await plan("consolidate", { periodEnd: PE });
    expect(JSON.stringify(run)).toMatch(/U cannot be translated from USD to INR: .*USD\/INR/);
  });

  it("FIN-FX-05 the dollar subsidiary is translated into rupees: closing rate for its balances, its dates' rates for profit and capital, the rest in reserves", async () => {
    await seedRates(cell, T, [["2026-04-01", "USD", "INR", "83"], ["2026-07-15", "USD", "INR", "84"], ["2026-08-10", "USD", "INR", "85"], ["2026-09-30", "USD", "INR", "86", "closing"]]);
    const perim = data<{ perimeter: { entityId: string; method: string }[] }>(await plan("group_perimeter", { asOf: PE })).perimeter;
    expect(perim.find((p) => p.entityId === "U")!.method).toBe("full");
    const run = await plan("consolidate", { periodEnd: PE });
    expect(run.checks.filter((c) => c.blocking && !c.ok)).toEqual([]);
    expect((await cell.ops.commit(T, run.planId, SU, run.hash)).status).toBe("committed");
    const tb = data<{ trialBalance: { accountId: string; consolidated: string }[] }>(await plan("group_trial_balance", { periodEnd: PE })).trialBalance;
    expect(Object.fromEntries(tb.filter((r) => r.consolidated !== "0").map((r) => [r.accountId, Number(BigInt(r.consolidated)) / 100]))).toEqual({
      "BS.cash": 100_000 + 1_118_000,           // P's ₹1,00,000 + U's $13,000 at 86
      "GRP.goodwill": 72_530.12,                // ₹70,000 at 83, retranslated at 86
      "BS.share_capital": -1_000_000,           // U's capital (₹8,30,000 at 83) eliminated against P's investment
      "BS.reserves": -40_530.12,                // the translation reserve, with ₹2,530.12 on goodwill
      "ITR.business": -420_000,                 // $5,000 at 84
      "PL.other_expenses": 170_000,             // $2,000 at 85
    });
  });

  it("FIN-FX-05 goodwill on the dollar subsidiary is its asset: kept in dollars from the acquisition date and retranslated at the closing rate, the difference in the translation reserve", async () => {
    const run = await plan("consolidate", { periodEnd: PE });
    const j = JSON.stringify(run);
    expect(j).toMatch(/Retranslate goodwill on U at the closing rate/);
    expect(j).toMatch(/₹70,000\.00 × 86 ÷ 83 = ₹72,530\.12/);
    expect(j).toMatch(/exchange difference ₹2,530\.12 to the translation reserve/);
  });
});
