/**
 * FIN-INS-01 investments: holdings by instrument and lot, classification, holder and custodian; purchases, sales, income and
 * valuation with the price's source and time; reconciliation of quantity and value to the custodian's statement.
 * Acceptance: a sale consumes supported lots once; a stale price is flagged; gains, income and valuation changes remain
 * distinguishable.
 *
 *   INFY  equity, FVTPL, current: 100 at ₹1,500 (10 April) and 50 at ₹1,600 (10 May); ₹1,700 on 30 June: +₹25,000
 *         sale of 120 on 15 July for ₹2,16,000, oldest first: cost ₹1,50,000 + ₹32,000; fair value share ₹20,000; gain ₹14,000
 *   GSEC  bond, FVOCI, non-current: 10 at ₹1,00,000 (1 April); ₹98,500 on 31 July: −₹15,000 to the reserve
 *         sale of 4 on 10 August for ₹3,96,000: cost ₹4,00,000, fair value share −₹6,000, reserve share −₹6,000 recycled:
 *         realised loss ₹4,000
 *   LIQ   mutual fund, AS 13 current investment at the lower of cost and fair value: 1,000.5 units for ₹40,000;
 *         ₹41.00 on 31 July (no write-up), ₹38.00 on 31 August: ₹38,019.00, written down by ₹1,981.00
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuid, type Line } from "@kuber/contracts";
import type { Cell } from "@kuber/core";
import { consume, units, valueOf, price } from "@kuber/investments";
import { enrol, startCell } from "./helpers.ts";

const T = "invest", B = "co1";
const SU = "superuser:ravi", CTRL = "controller:asha", TREAS = "treasurer:tara", AUD = "auditor:ana";
const clock = { value: "2026-08-31" };
let cell: Cell, stop: () => Promise<void>;
const R = (rupees: number) => BigInt(Math.round(rupees * 100)).toString();
const failing = (p: { checks: { label: string; ok: boolean; blocking: boolean }[] }) => p.checks.filter((c) => !c.ok && c.blocking).map((c) => c.label);
const plan = (op: string, input: unknown, preparer = TREAS) => cell.ops.plan(T, B, preparer, op, input);
async function planCommit(op: string, input: unknown, preparer = TREAS, approver = SU) {
  const p = await plan(op, input, preparer);
  expect(p.blocked, JSON.stringify(p.checks.filter((c) => !c.ok))).toBe(false);
  expect((await cell.ops.commit(T, p.planId, approver, p.hash)).status).toBe("committed");
  await cell.settle();
  return p;
}
const view = (from = "2026-04-01", to = "2026-08-31") => cell.investments.view(T, B, AUD, from, to);
const row = async (id: string, to?: string) => (await view("2026-04-01", to)).instruments.find((i) => i.instrumentId === id)!;
const balance = async (accountId: string) => {
  let v = 0n;
  for (const j of (await cell.gl.state(T, B)).journals.values()) for (const l of j.lines) if (l.accountId === accountId) v += BigInt(l.amount);
  return v;
};
const base = { holder: "the company", custodian: "NSDL", account: "IN300214-10002345", priceSource: null, closedOn: null };
let INFY = "", GSEC = "", LIQ = "";

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  await enrol(cell, T, [SU, CTRL, TREAS, AUD]);
  await cell.gl.openBook(T, B, T, "company", SU, { framework: "Ind AS" });
  const line = (accountId: string, amount: string): Line => ({ accountId, amount, dimensions: {} });
  await cell.gl.execute(T, B, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-04-01", narration: "Capital", voucherType: "journal",
    lines: [line("BANK", R(5_000_000)), line("CAPITAL", `-${R(5_000_000)}`)] }, { principal: SU });
  INFY = (await cell.investments.setInstrument(T, B, TREAS, { ...base, name: "Infosys Ltd equity shares", isin: "INE009A01021", kind: "equity", classification: "fvtpl", term: "current", priceSource: "NSE close", maxPriceAgeDays: 3 })).instrumentId;
  GSEC = (await cell.investments.setInstrument(T, B, TREAS, { ...base, name: "7.18% GOI 2033", isin: "IN0020230085", kind: "bond", classification: "fvoci", term: "non_current", priceSource: "FIMMDA", maxPriceAgeDays: 7 })).instrumentId;
  LIQ = (await cell.investments.setInstrument(T, B, TREAS, { ...base, custodian: "CAMS", name: "Liquid fund, growth", isin: null, kind: "mutual_fund", classification: "lower_of_cost_fv", term: "current", maxPriceAgeDays: 5 })).instrumentId;
  await cell.settle();
}, 120_000);
afterAll(async () => { await stop?.(); });

describe("FIN-INS-01 investments", () => {
  it("FIN-INS-01 lot arithmetic: oldest first or named lots, cost in proportion, a lot's last units take what is left", () => {
    const lots = [{ lotId: "b", date: "2026-05-10", quantity: units("50"), cost: 8_000_000n, remaining: units("50"), remainingCost: 8_000_000n },
      { lotId: "a", date: "2026-04-10", quantity: units("3"), cost: 100n, remaining: units("3"), remainingCost: 100n }];
    expect(consume(lots, units("4"))).toEqual([{ lotId: "a", quantity: units("3"), cost: 100n }, { lotId: "b", quantity: units("1"), cost: 160_000n }]);
    expect(consume(lots, units("1"), ["b"])).toEqual([{ lotId: "b", quantity: units("1"), cost: 160_000n }]);
    expect(consume(lots, units("1"), ["a", "a"])).toBeNull();
    expect(consume(lots, units("54"))).toBeNull();
    expect(valueOf(units("1000.5"), price("38"))).toBe(3_801_900n);
  });

  it("FIN-INS-01 an instrument keeps its classification, holder and custodian; a cost-model classification is checked against the kind", async () => {
    expect(await row(INFY)).toMatchObject({ classification: "fvtpl", term: "current", holder: "the company", custodian: "NSDL", isin: "INE009A01021", quantity: "0" });
    await expect(cell.investments.setInstrument(T, B, TREAS, { ...base, name: "Some equity", isin: null, kind: "equity", classification: "amortised_cost", term: "non_current", maxPriceAgeDays: 3 }))
      .rejects.toThrow(/only a debt instrument/);
    await expect(cell.investments.setInstrument(T, B, AUD, { ...base, name: "Some equity", isin: null, kind: "equity", classification: "fvtpl", term: "current", maxPriceAgeDays: 3 })).rejects.toThrow();
  });

  it("FIN-INS-01 purchases are lots at cost; fair value at a recorded price with its source and time goes to profit or loss", async () => {
    await planCommit("buy_investment", { instrumentId: INFY, quantity: "100", amount: "150000", date: "2026-04-10", bankAccountId: "BANK" });
    await planCommit("buy_investment", { instrumentId: INFY, quantity: "50", amount: "80000", date: "2026-05-10", bankAccountId: "BANK" }, CTRL, TREAS);
    await planCommit("buy_investment", { instrumentId: GSEC, quantity: "10", amount: "1000000", date: "2026-04-01", bankAccountId: "BANK" });
    await planCommit("buy_investment", { instrumentId: LIQ, quantity: "1000.5", amount: "40000", date: "2026-04-15", bankAccountId: "BANK" });
    const r = await cell.investments.recordPrices(T, B, TREAS, [{ instrumentId: INFY, date: "2026-06-30", price: "1700", source: "NSE close" }]);
    expect(r.recorded).toBe(1);
    const p = await planCommit("revalue_investments", { asOf: "2026-06-30", instrumentId: INFY });
    expect(p.sections?.[0]?.rows?.[0]?.[5]).toBe("₹25,000.00");
    const x = await row(INFY, "2026-06-30");
    expect(x).toMatchObject({ quantity: "150", cost: R(230_000), fairValueAdjustment: R(25_000), carrying: R(255_000), marketValue: R(255_000), ties: true });
    expect(x.price).toMatchObject({ price: "1700", date: "2026-06-30", source: "NSE close", stale: false, at: r.at });
    expect(x.lots.map((l) => l.remaining)).toEqual(["100", "50"]);
  });

  it("FIN-INS-01 a sale consumes the oldest lots once; a consumed lot cannot be sold again; the gain is apart from the fair value change", async () => {
    expect(failing(await plan("sell_investment", { instrumentId: INFY, quantity: "151", proceeds: "1", date: "2026-07-15", bankAccountId: "BANK" }))).toContain("Not more units than are held");
    const p = await planCommit("sell_investment", { instrumentId: INFY, quantity: "120", proceeds: "216000", date: "2026-07-15", bankAccountId: "BANK" });
    expect(p.data).toMatchObject({ cost: R(182_000), gain: R(14_000) });
    const x = await row(INFY);
    expect(x).toMatchObject({ quantity: "30", cost: R(48_000), fairValueAdjustment: R(5_000), ties: true });
    expect(x.lots).toEqual([expect.objectContaining({ date: "2026-05-10", remaining: "30", remainingCost: R(48_000) })]);
    expect(x.period).toMatchObject({ purchases: R(230_000), proceeds: R(216_000), costSold: R(182_000), realised: R(14_000), fairValueProfitOrLoss: R(25_000) });
    // The first lot is gone: naming it again is refused.
    const first = (await cell.investments.state(T, B)).movements.find((m) => m.instrumentId === INFY && m.kind === "purchase" && m.date === "2026-04-10")!.movementId;
    expect(failing(await plan("sell_investment", { instrumentId: INFY, quantity: "1", proceeds: "1700", date: "2026-07-16", bankAccountId: "BANK", lots: [first] }))).toContain("The lots hold the units");
    // Two plans for the same last units: only one of them commits.
    const a = await plan("sell_investment", { instrumentId: INFY, quantity: "30", proceeds: "51000", date: "2026-07-16", bankAccountId: "BANK" });
    const b = await plan("sell_investment", { instrumentId: INFY, quantity: "30", proceeds: "51500", date: "2026-07-16", bankAccountId: "BANK" });
    expect((await cell.ops.commit(T, a.planId, SU, a.hash)).status).toBe("committed");
    await expect(cell.ops.commit(T, b.planId, SU, b.hash)).rejects.toThrow();
    await cell.settle();
    expect((await row(INFY)).quantity).toBe("0");
  });

  it("FIN-INS-01 dividends and interest are income of their own; a stale price is flagged, a missing one blocks", async () => {
    await planCommit("record_investment_income", { instrumentId: INFY, kind: "dividend", amount: "600", date: "2026-07-20", bankAccountId: "BANK" });
    await planCommit("record_investment_income", { instrumentId: GSEC, kind: "interest", amount: "35900", date: "2026-07-31", bankAccountId: "BANK" });
    // No price for the bond yet.
    expect(failing(await plan("revalue_investments", { asOf: "2026-07-31", instrumentId: GSEC }))).toContain("A price for every instrument at fair value");
    await cell.investments.recordPrices(T, B, TREAS, [{ instrumentId: GSEC, date: "2026-07-31", price: "98500", source: "FIMMDA" }, { instrumentId: LIQ, date: "2026-07-31", price: "41", source: "AMFI NAV" }]);
    const p = await planCommit("revalue_investments", { asOf: "2026-07-31" });
    expect(p.checks.find((c) => c.label === "Prices are current")).toMatchObject({ ok: true });
    const g = await row(GSEC, "2026-07-31");
    expect(g).toMatchObject({ carrying: R(985_000), fairValueAdjustment: R(-15_000), oci: R(-15_000) });
    expect(g.period).toMatchObject({ interest: R(35_900), fairValueOci: R(-15_000), fairValueProfitOrLoss: "0" });
    expect((await row(LIQ, "2026-07-31")).fairValueAdjustment).toBe("0");                     // never above cost
    // A month later the bond's price is stale; the view and the next revaluation say so.
    await cell.investments.recordPrices(T, B, TREAS, [{ instrumentId: LIQ, date: "2026-08-31", price: "38", source: "AMFI NAV" }]);
    expect((await view()).stale).toEqual([{ instrumentId: GSEC, name: "7.18% GOI 2033", priceDate: "2026-07-31" }]);
    const q = await plan("revalue_investments", { asOf: "2026-08-31" });
    expect(q.checks.find((c) => c.label === "Prices are current")).toMatchObject({ ok: false, blocking: false, detail: "stale: 7.18% GOI 2033 (2026-07-31)" });
  });

  it("FIN-INS-01 AS 13: a current investment is written down below cost at the lower of cost and fair value", async () => {
    const p = await planCommit("revalue_investments", { asOf: "2026-08-31", instrumentId: LIQ });
    expect(p.sections?.[0]?.rows?.[0]?.slice(3)).toEqual(["₹38,019.00", "₹40,000.00", "-₹1,981.00"]);
    expect(await row(LIQ)).toMatchObject({ quantity: "1000.5", carrying: R(38_019), fairValueAdjustment: R(-1_981) });
  });

  it("FIN-INS-01 an FVOCI bond sold: its reserve share goes to profit or loss with the gain on sale", async () => {
    const p = await planCommit("sell_investment", { instrumentId: GSEC, quantity: "4", proceeds: "396000", date: "2026-08-10", bankAccountId: "BANK" });
    expect(p.data).toMatchObject({ cost: R(400_000), gain: R(-4_000) });
    const g = await row(GSEC);
    expect(g).toMatchObject({ quantity: "6", cost: R(600_000), fairValueAdjustment: R(-9_000), oci: R(-9_000), ties: true });
    expect(g.period.realised).toBe(R(-4_000));
  });

  it("FIN-INS-01 gains, income and fair value changes stay on their own accounts", async () => {
    // Realised: INFY +₹14,000 and −₹2,000 (the last 30 sold at ₹51,000 against cost ₹48,000 and adjustment ₹5,000); GSEC −₹4,000.
    expect(await balance("INVGAIN")).toBe(-BigInt(R(8_000)));
    expect(await balance("INVFVPL")).toBe(-BigInt(R(25_000)) + BigInt(R(1_981)));
    expect(await balance("INVOCI")).toBe(BigInt(R(9_000)));
    expect(await balance("INVDIV")).toBe(-BigInt(R(600)));
    expect(await balance("INVINT")).toBe(-BigInt(R(35_900)));
    const t = (await view()).totals;
    expect(t).toMatchObject({ realised: R(8_000), dividends: R(600), interest: R(35_900), fairValueProfitOrLoss: R(23_019), fairValueOci: R(-15_000) });
  });

  it("FIN-INS-01 the custodian's statement is reconciled by quantity and value; every difference is listed", async () => {
    const bad = await cell.investments.reconcile(T, B, TREAS, { custodian: "NSDL", asOf: "2026-08-31", holdings: [
      { isin: "IN0020230085", quantity: "6", value: R(591_000) }, { isin: "INE002A01018", name: "Reliance Industries", quantity: "10" }] });
    expect(bad.matched).toBe(false);
    expect(bad.lines).toEqual([
      expect.objectContaining({ instrumentId: GSEC, bookQuantity: "6", custodianQuantity: "6", bookValue: R(591_000), valueDiff: "0" }),
      expect.objectContaining({ isin: "INE002A01018", bookQuantity: "0", custodianQuantity: "10", quantityDiff: "+10" }),
    ]);
    const ok = await cell.investments.reconcile(T, B, TREAS, { custodian: "NSDL", asOf: "2026-08-31", holdings: [{ isin: "IN0020230085", quantity: "6" }] });
    expect(ok.matched).toBe(true);
    const short = await cell.investments.reconcile(T, B, TREAS, { custodian: "CAMS", asOf: "2026-08-31", holdings: [{ instrumentId: LIQ, quantity: "1000" }] });
    expect(short.lines[0]).toMatchObject({ bookQuantity: "1000.5", custodianQuantity: "1000", quantityDiff: "-0.5" });
    expect((await view()).recons.map((r) => r.matched)).toEqual([false, true, false]);
  });
});
