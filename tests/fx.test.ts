/**
 * FIN-GL-04 foreign currency. The ledger stays in INR; a line on a monetary account carries its foreign side.
 *
 * Hand-computed case (an Indian studio invoicing a US client):
 *   10 Oct  invoice USD 10,000.00 at 83.50                      Dr Debtors ₹8,35,000.00   Cr Fees
 *   31 Oct  revalue at 84.10: USD 10,000 = ₹8,41,000.00         Dr Debtors ₹6,000.00      Cr unrealised exchange ₹6,000.00
 *   15 Nov  USD 6,000 received, the bank credits ₹5,02,800.00 (83.80)
 *           carrying value of USD 6,000 = 8,41,000 x 6/10 = ₹5,04,600.00
 *                                                              Dr Bank 5,02,800  Dr realised exchange 1,800  Cr Debtors 5,04,600
 *   20 Nov  USD 4,000 received, ₹3,38,000.00 (84.50); carrying of the rest = ₹3,36,400.00
 *                                                              Dr Bank 3,38,000  Cr Debtors 3,36,400  Cr realised exchange 1,600
 *   Debtors: USD 0 and ₹0. Received ₹8,40,800 for an invoice booked at ₹8,35,000: ₹5,800 gained in all
 *   = ₹6,000 unrealised gain - ₹200 net realised loss.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CURRENCY_EXPONENT, divRound, parseForeign, parseRate, toBookMinor, uuid, type Line } from "@kuber/contracts";
import { bookStream, fxPositions, verifyChain } from "@kuber/gl";
import { FX_REALISED, FX_UNREALISED } from "@kuber/ops";
import type { Cell } from "@kuber/core";
import { enrol, seedRates, startCell } from "./helpers.ts";

const T = "fx", B = "studio", OWNER = "owner:fx", CTRL = "controller:fx", PREP = "preparer:fx";
const clock = { value: "2026-11-25" };
let cell: Cell, stop: () => Promise<void>;
const L = (accountId: string, amount: bigint, extra: Partial<Line> = {}): Line => ({ accountId, amount: amount.toString(), dimensions: {}, ...extra });
const post = (txnDate: string, lines: Line[], journalId = uuid()) => cell.gl.execute(T, B, { kind: "PostJournal", journalId, txnDate, narration: "fx test", lines }, { principal: OWNER });
const bal = async (account: string, party?: string) => {
  let b = 0n;
  for (const j of (await cell.gl.state(T, B)).journals.values()) for (const l of j.lines) if (l.accountId === account && (!party || l.partyId === party)) b += BigInt(l.amount);
  return b;
};
async function planCommit(op: string, input: unknown, by = PREP, checker = CTRL) {
  const p = await cell.ops.plan(T, B, by, op, input);
  expect(p.blocked, JSON.stringify(p.checks.filter((c) => !c.ok))).toBe(false);
  expect((await cell.ops.commit(T, p.planId, checker, p.hash)).status).toBe("committed");
  await cell.settle();
  return p;
}
const usd = (dollars: string, rate?: string) => ({ currency: "USD", amount: dollars, ...(rate ? { rate } : {}) });

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  await enrol(cell, T, [OWNER, CTRL, PREP]);
  // These requirements test the second-approver control, which a workspace switches on (off by default since 28 Nov 2026).
  await cell.identity.setSettings(T, OWNER, { soloOwner: false, sodLimitPaise: null, requireSecondApprover: true });
  await cell.gl.openBook(T, B, "studio", "company", OWNER);
  await post("2026-04-01", [L("BANK", 10_000_000n), L("OPENING", -10_000_000n)]);
  for (const [partyId, kind, name] of [["cust-us", "customer", "Halcyon Labs Inc (USA)"], ["vend-uk", "vendor", "Northlight Fonts Ltd (UK)"], ["cust-in", "customer", "Local Pvt Ltd"]] as const)
    await cell.parties.register(T, OWNER, { partyId, entityId: "studio", kind, name });
  // FIN-FX-02: the rates every posting below looks up.
  await seedRates(cell, T, [["2026-10-01", "USD", "INR", "83.50"], ["2026-10-10", "USD", "INR", "83.50"], ["2026-10-31", "USD", "INR", "84.10", "closing"],
    ["2026-11-10", "GBP", "INR", "104.65"], ["2026-10-31", "GBP", "INR", "105.00", "closing"]]);
  await cell.settle();
}, 120_000);
afterAll(async () => { await stop?.(); });

describe("FIN-GL-04 currency arithmetic", () => {
  it("FIN-GL-04 rates and conversions are exact integers, half away from zero; exponents follow ISO 4217", () => {
    expect(parseRate("83.5")).toBe(835_000_000_000n);
    expect(() => parseRate("0")).toThrow(/positive/);
    expect(() => parseRate("83.12345678901")).toThrow(/up to 10 decimals/);
    expect(toBookMinor(1_000_000n, "USD", "83.50")).toBe(83_500_000n);                 // USD 10,000.00 -> ₹8,35,000.00
    expect(toBookMinor(1n, "USD", "83.415")).toBe(83n);                                // 0.83415 rupee -> 83 paise
    expect(toBookMinor(-1n, "USD", "83.415")).toBe(-83n);
    expect(toBookMinor(1n, "USD", "0.005")).toBe(0n);                                  // 0.005 paise rounds to 0
    expect(toBookMinor(1n, "USD", "0.5")).toBe(1n);                                    // 0.5 paise rounds up
    expect(CURRENCY_EXPONENT.JPY).toBe(0);
    expect(toBookMinor(150_000n, "JPY", "0.5562")).toBe(8_343_000n);                   // ¥1,50,000 x 0.5562 = ₹83,430.00
    expect(parseForeign("12,500.255", "USD")).toBe(1_250_026n);
    expect(parseForeign("150000", "JPY")).toBe(150_000n);
    expect(divRound(-5n, 2n)).toBe(-3n);
  });
});

describe("FIN-GL-04 the ledger checks every foreign-currency line", () => {
  it("FIN-GL-04 a transaction's rupees are exactly its foreign amount at its rate", async () => {
    await expect(post("2026-10-01", [L("DEBTORS", 83_500_001n, { partyId: "cust-us", fx: { currency: "USD", amount: "1000000", rate: "83.50", kind: "transaction" } }), L("FEES", -83_500_001n)]))
      .rejects.toThrow(/fx_amount_mismatch|is 83500000 paise, not 83500001/);
    await expect(post("2026-10-01", [L("DEBTORS", 83_500_000n, { partyId: "cust-us", fx: { currency: "USD", amount: "-1000000", rate: "83.50", kind: "transaction" } }), L("FEES", -83_500_000n)]))
      .rejects.toThrow(/same side/);
    // FIN-FX-02: the rate is the rates table's; a different one is refused, none on the date (or the days before) too.
    await expect(post("2026-10-01", [L("DEBTORS", 83_600_000n, { partyId: "cust-us", fx: { currency: "USD", amount: "1000000", rate: "83.60", kind: "transaction" } }), L("FEES", -83_600_000n)]))
      .rejects.toThrow(/rates table's USD\/INR spot rate for 2026-10-01 is 83.50 \(test rates, 2026-10-01\), not 83.60/);
    await expect(post("2026-09-20", [L("DEBTORS", 83_500_000n, { partyId: "cust-us", fx: { currency: "USD", amount: "1000000", rate: "83.50", kind: "transaction" } }), L("FEES", -83_500_000n)]))
      .rejects.toThrow(/no approved spot rate for USD\/INR on 2026-09-20/);
  });

  it("FIN-FX-02 a transaction takes its rate from the rates table and keeps where it came from", async () => {
    const j = uuid();
    await post("2026-10-03", [L("DEBTORS", 835_000n, { partyId: "cust-in", fx: { currency: "USD", amount: "10000", kind: "transaction" } }), L("FEES", -835_000n)], j);
    const line = (await cell.gl.state(T, B)).journals.get(j)!.lines[0]!;
    expect(line.fx).toMatchObject({ rate: "83.50", rateType: "spot", rateDate: "2026-10-01", rateSource: "test rates" });
    expect(line.fx!.rateId).toMatch(/.+/);
    await cell.gl.execute(T, B, { kind: "ReverseJournal", journalId: j, reversalJournalId: uuid(), reason: "test only" }, { principal: OWNER });
    await cell.settle();
  });

  it("FIN-GL-04 only a supported foreign currency, and only on a monetary account", async () => {
    await expect(post("2026-10-01", [L("DEBTORS", 100n, { partyId: "cust-us", fx: { currency: "XYZ", amount: "100", rate: "1", kind: "transaction" } }), L("FEES", -100n)]))
      .rejects.toThrow(/XYZ is not a supported foreign currency/);
    await expect(post("2026-10-01", [L("DEBTORS", 100n, { partyId: "cust-us", fx: { currency: "INR", amount: "100", rate: "1", kind: "transaction" } }), L("FEES", -100n)]))
      .rejects.toThrow(/INR is not a supported foreign currency/);
    await expect(post("2026-10-01", [L("DEBTORS", 8350n, { partyId: "cust-us" }), L("FEES", -8350n, { fx: { currency: "USD", amount: "-100", rate: "83.50", kind: "transaction" } })]))
      .rejects.toThrow(/FEES is not a monetary account/);
  });

  it("FIN-GL-04 the foreign side is part of the hash chain: changing it breaks verification", async () => {
    const j = uuid();
    await post("2026-10-02", [L("DEBTORS", 835_000n, { partyId: "cust-in", fx: { currency: "USD", amount: "10000", rate: "83.50", kind: "transaction" } }), L("FEES", -835_000n)], j);
    await cell.gl.execute(T, B, { kind: "ReverseJournal", journalId: j, reversalJournalId: uuid(), reason: "wrong customer" }, { principal: OWNER });
    await cell.settle();
    expect(fxPositions(await cell.gl.state(T, B)).find((p) => p.partyId === "cust-in")).toMatchObject({ fx: 0n, paise: 0n });   // the reversal negates both sides
    const events = await cell.store.readStream(T, bookStream(T, B));
    expect(verifyChain(events)).toBeNull();
    const posted = events.find((e) => e.type === "JournalPosted" && (e.data as { journalId: string }).journalId === j)!;
    const tampered = structuredClone(posted);
    (tampered.data as { lines: Line[] }).lines[0]!.fx!.rate = "80.00";
    expect(verifyChain(events.map((e) => (e === posted ? tampered : e)))).toBe(j);
  });
});

describe("FIN-GL-04 a dollar invoice: issued, revalued, settled in two receipts", () => {
  let invoiceId = "";

  it("FIN-GL-04 the invoice is entered in dollars at the day's rate; the rupees follow", async () => {
    const p = await planCommit("journal", { voucherType: "sales", date: "2026-10-10", narration: "Brand system for Halcyon Labs", reference: "SG-EX-001",
      lines: [{ account: "DEBTORS", party: "cust-us", side: "debit", fx: usd("10000.00", "83.50") }, { account: "FEES", credit: "835000" }] });
    invoiceId = p.journals[0]!.journalId;
    expect(await bal("DEBTORS", "cust-us")).toBe(83_500_000n);
    expect(fxPositions(await cell.gl.state(T, B)).find((x) => x.partyId === "cust-us")).toMatchObject({ currency: "USD", fx: 1_000_000n, paise: 83_500_000n });
    // A rupee amount that does not follow from the rate is refused at the plan.
    const wrong = await cell.ops.plan(T, B, PREP, "journal", { voucherType: "sales", date: "2026-10-10", narration: "Wrong rupees", lines: [{ account: "DEBTORS", party: "cust-us", debit: "835100", fx: usd("10000", "83.50") }, { account: "FEES", credit: "835100" }] });
    expect(wrong.checks.find((c) => /rupee amount follows/.test(c.label))).toMatchObject({ ok: false });
  });

  it("FIN-GL-04 revaluation at the month end restates the position at the closing rate; a second person approves it", async () => {
    const p = await cell.ops.plan(T, B, CTRL, "fx_revalue", { asOf: "2026-10-31", rates: { USD: "84.10" }, source: "RBI reference rate, 31 October 2026" });
    expect(p.blocked, JSON.stringify(p.checks.filter((c) => !c.ok))).toBe(false);
    expect(p.summary).toMatch(/gain of ₹6,000.00/);
    await expect(cell.ops.commit(T, p.planId, PREP, p.hash)).rejects.toThrow(/may not plan.approve.period/);              // a preparer never approves a period operation
    await expect(cell.ops.commit(T, p.planId, CTRL, p.hash)).rejects.toThrow(/someone other than its preparer/);         // nor does the one who prepared it
    expect((await cell.ops.commit(T, p.planId, OWNER, p.hash)).status).toBe("committed");
    await cell.settle();
    expect(await bal("DEBTORS", "cust-us")).toBe(84_100_000n);
    expect(await bal(FX_UNREALISED)).toBe(-600_000n);
    expect(fxPositions(await cell.gl.state(T, B)).find((x) => x.partyId === "cust-us")).toMatchObject({ fx: 1_000_000n, paise: 84_100_000n });
    // Nothing left to restate at the same rate; a currency without a rate blocks.
    expect((await cell.ops.plan(T, B, PREP, "fx_revalue", { asOf: "2026-10-31", rates: { USD: "84.10" }, source: "again" })).blocked).toBe(true);
    // FIN-FX-02: without rates the table's closing rate is used (nothing left to restate); a rate that differs from the table blocks.
    expect((await cell.ops.plan(T, B, PREP, "fx_revalue", { asOf: "2026-10-31" })).checks.find((c) => /Something to restate/.test(c.label))).toMatchObject({ ok: false });
    expect((await cell.ops.plan(T, B, PREP, "fx_revalue", { asOf: "2026-10-31", rates: { USD: "85" }, source: "a guess" })).checks.find((c) => /agree with the rates table/.test(c.label))).toMatchObject({ ok: false });
  });

  it("FIN-GL-04 a part receipt settles at the carrying value; the difference to the rupees received is a realised loss", async () => {
    const p = await planCommit("journal", { voucherType: "receipt", date: "2026-11-15", narration: "Halcyon part payment, FIRC 7731",
      lines: [{ account: "BANK", debit: "502800" }, { account: "DEBTORS", party: "cust-us", side: "credit", fx: usd("6000.00"), bill: invoiceId }] });
    expect(p.journals[0]!.lines.map((l) => [l.accountId, l.amount])).toEqual([["BANK", "50280000"], ["DEBTORS", "-50460000"], [FX_REALISED, "180000"]]);
    expect((await cell.gl.state(T, B)).accounts.get(FX_REALISED)).toMatchObject({ nature: "income", taxonomyTag: "PL.other_income" });   // the plan added the exchange account
    expect(fxPositions(await cell.gl.state(T, B)).find((x) => x.partyId === "cust-us")).toMatchObject({ fx: 400_000n, paise: 33_640_000n });
  });

  it("FIN-GL-04 the customer's portal shows the invoice in dollars: USD 4,000 open, and no revaluation line", async () => {
    await cell.identity.addMember(T, "operator:test", { principal: "customer:halcyon", partyId: "cust-us" });
    const c = await cell.portal.customer(T, "customer:halcyon");
    expect(c.statement.foreignBalances).toEqual({ USD: "400000" });
    expect(c.statement.lines.every((l) => l.currency === "USD")).toBe(true);                 // the revaluation line is the company's, not the customer's
    expect(c.statement.lines.map((l) => l.foreignAmount)).toEqual(["1000000", "-600000"]);
    expect(c.openItems).toEqual([expect.objectContaining({ currency: "USD", foreignAmount: "1000000", open: "400000", againstBill: "600000", status: "partly_paid" })]);
  });

  it("FIN-GL-04 the bill is settled in dollars: more than is open on it is refused, in dollars", async () => {
    const over = await cell.ops.plan(T, B, PREP, "journal", { voucherType: "receipt", date: "2026-11-20", narration: "Too much",
      lines: [{ account: "BANK", debit: "500000" }, { account: "DEBTORS", party: "cust-us", side: "credit", fx: usd("5000.00"), bill: invoiceId }] });
    expect(over.blocked).toBe(true);
    expect(JSON.stringify(over.checks.filter((c) => !c.ok))).toMatch(/USD 4,000.00 open/);
    expect(over.checks.filter((c) => !c.ok).map((c) => c.label)).toEqual(["Line 2: settles what is open in USD"]);       // only the reason, no knock-on noise
    await expect(post("2026-11-20", [L("BANK", 1000n), L("DEBTORS", -1000n, { partyId: "cust-us", dimensions: { bill: invoiceId } })])).rejects.toThrow(/USD bill: it is settled with its USD amount/);
  });

  it("FIN-GL-04 the final receipt takes exactly what is left; dollars and rupees reach zero together", async () => {
    const p = await planCommit("journal", { voucherType: "receipt", date: "2026-11-20", narration: "Halcyon final payment, FIRC 7790",
      lines: [{ account: "BANK", debit: "338000" }, { account: "DEBTORS", party: "cust-us", side: "credit", fx: usd("4000.00"), bill: invoiceId }] });
    expect(p.journals[0]!.lines.map((l) => [l.accountId, l.amount])).toEqual([["BANK", "33800000"], ["DEBTORS", "-33640000"], [FX_REALISED, "-160000"]]);
    expect(await bal("DEBTORS", "cust-us")).toBe(0n);
    expect(fxPositions(await cell.gl.state(T, B)).find((x) => x.partyId === "cust-us")).toMatchObject({ fx: 0n, paise: 0n });
    // ₹8,40,800 received for ₹8,35,000 booked: ₹6,000 unrealised gain, ₹200 net realised loss.
    expect([await bal(FX_UNREALISED), await bal(FX_REALISED)]).toEqual([-600_000n, 20_000n]);
    expect(await bal("FEES")).toBe(-83_500_000n);
  });

  it("FIN-GL-04 a settlement or revaluation cannot be dated before the position last moved", async () => {
    await planCommit("journal", { voucherType: "purchase", date: "2026-11-10", narration: "Font licence, Northlight", lines: [{ account: "BIZEXP", debit: "52325" }, { account: "CREDITORS", party: "vend-uk", side: "credit", fx: { currency: "GBP", amount: "500.00", rate: "104.65" } }] });
    await expect(post("2026-11-05", [L("CREDITORS", 5_232_500n, { partyId: "vend-uk", fx: { currency: "GBP", amount: "50000", kind: "settlement" } }), L("BANK", -5_232_500n)]))
      .rejects.toThrow(/nothing is open|moved on 2026-11-10/);
    const back = await cell.ops.plan(T, B, PREP, "fx_revalue", { asOf: "2026-10-31", rates: { GBP: "105.00", USD: "84.10" }, source: "late" });
    // The dollar receivable was settled in November: revaluing 31 October again now would restate a position that has moved since.
    expect(back.checks.find((c) => /No position has moved after the period end/.test(c.label))).toMatchObject({ ok: false, detail: expect.stringMatching(/DEBTORS cust-us USD/) });
    const p = await cell.ops.plan(T, B, OWNER, "fx_positions", { asOf: "2026-11-25" });
    expect((p.data as { positions: { currency: string; fx: string; paise: string }[] }).positions).toEqual([expect.objectContaining({ currency: "GBP", fx: "-50000", paise: "-5232500" })]);
  });
});
