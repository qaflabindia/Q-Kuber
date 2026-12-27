/**
 * Multi-currency units and the exchange rates table. Each test is named by the requirement it proves:
 *   FIN-FX-01  each unit (book) has its functional (original) currency and a reporting currency; a ledger currency has two
 *              decimals; the reporting currency changes only from a date after locked periods and posted journals
 *   FIN-FX-02  every new journal looks its rates up in the table and keeps them on its lines: the original currency and
 *              rate and the reporting currency and rate, with the rate's id, type, date and source; reporting amounts
 *              balance; no approved rate refuses the posting; a reversal keeps the original rates
 *   FIN-FX-03  the table is kept up: rates recorded by one person and approved by another, trusted feeds (ECB) approved
 *              as fetched, files imported, later rates supersede earlier ones for new lookups only, cross rates through
 *              a pivot, weekend tolerance, gaps and stale pairs reported
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuid, type Line } from "@kuber/contracts";
import type { Cell } from "@kuber/core";
import { parseCsv, parseEcb } from "@kuber/rates";
import { enrol, startCell } from "./helpers.ts";

const T = "multi";
const SU = "superuser:mira", CTRL = "controller:omar", STAFF = "staff:lee", TRES = "treasurer:ana";
const clock = { value: "2026-10-20" };
let cell: Cell, stop: () => Promise<void>;
const feed = { body: "" };

const L = (accountId: string, amount: bigint, extra: Partial<Line> = {}): Line => ({ accountId, amount: amount.toString(), dimensions: {}, ...extra });
const post = (book: string, txnDate: string, lines: Line[], journalId = uuid()) =>
  cell.gl.execute(T, book, { kind: "PostJournal", journalId, txnDate, narration: "fx test", lines }, { principal: SU }).then(() => journalId);
const line = async (book: string, j: string, i = 0) => (await cell.gl.state(T, book)).journals.get(j)!.lines[i]!;
async function rates(rows: [string, string, string, string, ("spot" | "average" | "closing")?][], source = "RBI reference rate") {
  const r = await cell.rates.record(T, STAFF, rows.map(([date, base, quote, rate, type]) => ({ date, base, quote, rate, type: type ?? "spot" })), source);
  if (r.recorded.length) await cell.rates.approve(T, CTRL, r.recorded);
  return r;
}

const ECB = `<?xml version="1.0" encoding="UTF-8"?><gesmes:Envelope><Cube>
  <Cube time="2026-10-16"><Cube currency="USD" rate="1.0800"/><Cube currency="GBP" rate="0.8400"/><Cube currency="INR" rate="90.1000"/></Cube>
  <Cube time="2026-10-15"><Cube currency="USD" rate="1.0790"/><Cube currency="GBP" rate="0.8390"/><Cube currency="INR" rate="90.0000"/></Cube>
</Cube></gesmes:Envelope>`;

beforeAll(async () => {
  const f = await startCell(clock, { fetch: async () => ({ ok: true, status: 200, text: async () => feed.body }) } as never);
  cell = f.cell; stop = f.stop;
  await enrol(cell, T, [SU, CTRL, STAFF, TRES]);
  await cell.gl.openBook(T, "inr", T, "company", SU, { framework: "Ind AS", reportingCurrency: "USD" });
  await cell.gl.openBook(T, "uk", "ukco", "company", SU, { framework: "UK GAAP", functionalCurrency: { code: "GBP", exponent: 2 }, reportingCurrency: "USD" });
  await cell.gl.openBook(T, "plain", T, "company", SU, { framework: "Ind AS" });
  for (const [partyId, entityId] of [["acme-us", T], ["acme-us-uk", "ukco"]] as const) await cell.parties.register(T, SU, { partyId, entityId, kind: "customer", name: `Acme ${partyId}` });
  await cell.settle();
}, 120_000);
afterAll(async () => { await stop?.(); });

describe("FIN-FX-01 functional and reporting currency per unit", () => {
  it("FIN-FX-01 a unit keeps its ledger in its functional currency and reports in its reporting currency", async () => {
    const uk = await cell.gl.state(T, "uk"), inr = await cell.gl.state(T, "inr"), plain = await cell.gl.state(T, "plain");
    expect(uk.config).toMatchObject({ functionalCurrency: { code: "GBP", exponent: 2 }, reportingCurrency: "USD" });
    expect(inr.config).toMatchObject({ functionalCurrency: { code: "INR" }, reportingCurrency: "USD" });
    expect(plain.config).toMatchObject({ functionalCurrency: { code: "INR" }, reportingCurrency: "INR" });
    // The ledger keeps two decimals: a currency without them is not a ledger currency.
    await expect(cell.gl.openBook(T, "jp", T, "company", SU, { functionalCurrency: { code: "JPY", exponent: 2 } })).rejects.toThrow(/cannot be a functional currency/);
    await expect(cell.gl.openBook(T, "kw", T, "company", SU, { reportingCurrency: "KWD" })).rejects.toThrow(/cannot be a reporting currency/);
    // A journal in another currency than the unit's is refused: a foreign amount goes on the line.
    await expect(cell.gl.execute(T, "uk", { kind: "PostJournal", journalId: uuid(), txnDate: "2026-10-16", narration: "x", currency: "INR", lines: [L("BANK", 100n), L("OPENING", -100n)] }, { principal: SU }))
      .rejects.toThrow(/the book's ledger is GBP/);
  });

  it("FIN-FX-01 the reporting currency changes only from a date after the last journal and any locked period", async () => {
    await cell.gl.execute(T, "plain", { kind: "SetReportingCurrency", currency: "EUR", from: "2026-01-01", reason: "group reports in euro" }, { principal: SU });
    expect((await cell.gl.state(T, "plain")).config).toMatchObject({ reportingCurrency: "EUR", reportingCurrencyChanges: [{ from: "2026-01-01", currency: "EUR", previous: "INR" }] });
    await expect(cell.gl.execute(T, "plain", { kind: "SetReportingCurrency", currency: "USD", from: "2026-01-01" }, { principal: STAFF })).rejects.toThrow(/superuser, owner or controller/);
  });
});

describe("FIN-FX-03 the rates table", () => {
  it("FIN-FX-03 a rate is used only once approved, by someone other than the person who recorded it", async () => {
    const r = await cell.rates.record(T, STAFF, [{ date: "2026-10-01", base: "USD", quote: "INR", rate: "83.50", type: "spot" }], "RBI reference rate");
    expect(await cell.rates.lookup(T, CTRL, "USD", "INR", "spot", "2026-10-01")).toBeNull();
    await expect(cell.rates.approve(T, STAFF, r.recorded)).rejects.toThrow();
    await expect(cell.rates.record(T, "auditor:x", [{ date: "2026-10-02", base: "USD", quote: "INR", rate: "83.6", type: "spot" }], "x y")).rejects.toThrow();
    await cell.rates.approve(T, CTRL, r.recorded);
    expect(await cell.rates.lookup(T, CTRL, "USD", "INR", "spot", "2026-10-01")).toMatchObject({ rate: "83.50", rateType: "spot", rateDate: "2026-10-01", rateSource: "RBI reference rate" });
    // The same rate again is skipped; a different one supersedes it for new lookups.
    expect((await rates([["2026-10-01", "USD", "INR", "83.5"]])).skipped).toHaveLength(1);
    const rej = await cell.rates.record(T, STAFF, [{ date: "2026-10-01", base: "USD", quote: "INR", rate: "99", type: "spot" }], "typo");
    await cell.rates.reject(T, CTRL, rej.recorded[0]!, "typing error");
    expect((await cell.rates.list(T, CTRL, { pending: true })).rates).toHaveLength(0);
  });

  it("FIN-FX-03 inverse and cross rates, weekend tolerance, average and closing", async () => {
    await rates([["2026-10-02", "USD", "INR", "83.60"], ["2026-10-02", "EUR", "USD", "1.08"], ["2026-10-31", "USD", "INR", "84.10", "closing"]]);
    // Saturday and Sunday use Friday's rate; the line says the date it was quoted for.
    expect(await cell.rates.lookup(T, CTRL, "USD", "INR", "spot", "2026-10-04")).toMatchObject({ rate: "83.60", rateDate: "2026-10-02" });
    expect(await cell.rates.lookup(T, CTRL, "USD", "INR", "spot", "2026-10-09")).toBeNull();                  // beyond 4 days
    expect(await cell.rates.lookup(T, CTRL, "INR", "USD", "spot", "2026-10-02")).toMatchObject({ rate: "0.0119617225", path: "USD/INR inverted" });
    // EUR to INR through the USD pivot: 1.08 x 83.60.
    expect(await cell.rates.lookup(T, CTRL, "EUR", "INR", "spot", "2026-10-02")).toMatchObject({ rate: "90.288", path: "EUR/USD × USD/INR" });
    expect(await cell.rates.lookup(T, CTRL, "USD", "INR", "average", "2026-10-31")).toMatchObject({ rate: "83.55", rateType: "average", rateSource: "computed: mean of 2 spot rate(s)" });
    expect(await cell.rates.lookup(T, CTRL, "USD", "INR", "closing", "2026-10-31")).toMatchObject({ rate: "84.10", rateType: "closing" });
    expect(await cell.rates.lookup(T, CTRL, "USD", "INR", "closing", "2026-10-05")).toMatchObject({ rate: "83.60", rateType: "spot" });  // no closing rate: the spot rate, and it says so
  });

  it("FIN-FX-03 files and the ECB feed: a person's file waits for approval, the trusted feed is approved as fetched", async () => {
    expect(parseEcb(ECB).rates).toHaveLength(6);
    expect(parseCsv("date,base,quote,rate,type\n2026-10-05,usd,inr,83.70,spot\n2026-13-01,USD,INR,1,spot").problems).toEqual(["row 3: bad date 2026-13-01"]);
    await expect(cell.rates.importFile(T, STAFF, "csv", "date,base,quote,rate\n2026-10-05,USD,INR,abc", "bank file")).rejects.toThrow(/bad rate/);
    const csv = await cell.rates.importFile(T, STAFF, "csv", "date,base,quote,rate\n2026-10-05,USD,INR,83.70\n2026-10-06,USD,INR,83.72", "HDFC treasury file");
    expect(csv).toMatchObject({ rows: 2 });
    expect((await cell.rates.list(T, CTRL, { pending: true })).pending).toBe(2);
    await cell.rates.approve(T, CTRL, csv.recorded);
    feed.body = ECB;
    const e = await cell.rates.fetchEcb(T);
    expect(e).toMatchObject({ rows: 6 });
    expect(e.recorded).toHaveLength(6);
    expect(await cell.rates.lookup(T, CTRL, "EUR", "GBP", "spot", "2026-10-16")).toMatchObject({ rate: "0.84", rateSource: "ECB" });
    expect((await cell.rates.fetchEcb(T)).skipped).toHaveLength(6);                                         // fetched again: nothing new
    // A feed the policy does not trust is not approved by fetching.
    await cell.rates.setPolicy(T, TRES, { pivots: ["USD", "EUR"], maxAgeDays: 4, trustedFeeds: [] });
    await expect(cell.rates.fetchEcb(T)).rejects.toThrow(/not a trusted feed/);
    await cell.rates.setPolicy(T, TRES, { pivots: ["USD", "EUR"], maxAgeDays: 4, trustedFeeds: ["ECB"] });
  });

  it("FIN-FX-03 gaps: business days without a rate, month ends without a closing rate, stale pairs", async () => {
    const books = await Promise.all(["inr", "uk", "plain"].map((b) => cell.gl.state(T, b)));
    const g = await cell.rates.gaps(T, CTRL, books, "2026-10-01", "2026-10-20");
    const inrUsd = g.pairs.find((p) => p.from === "INR" && p.to === "USD")!;
    // 6 October's rate serves to the 10th; 15 and 16 October come from the ECB through the euro; the 19th and 20th from the 16th.
    expect(inrUsd.missingSpot).toEqual(["2026-10-12", "2026-10-13", "2026-10-14"]);
    expect(inrUsd.missingClosing).toEqual([]);
    const gbpUsd = g.pairs.find((p) => p.from === "GBP" && p.to === "USD")!;
    expect(gbpUsd.missingSpot).toContain("2026-10-01");
    expect(g.pairs.map((p) => `${p.from}/${p.to}`)).toEqual(expect.arrayContaining(["GBP/USD", "INR/EUR", "INR/USD"]));
    expect(inrUsd.stale).toBe(false);
  });
});

describe("FIN-FX-02 every transaction holds its original and reporting currency and rate", () => {
  it("FIN-FX-02 each line of an INR unit reporting in USD carries its USD amount at the table's rate, and the journal balances in USD", async () => {
    const j = await post("inr", "2026-10-06", [L("BANK", 1_000_000n), L("FEES", -333_333n), L("FEES", -333_333n), L("FEES", -333_334n)]);
    const lines = (await cell.gl.state(T, "inr")).journals.get(j)!.lines;
    // 1 / 83.72 = 0.0119445772 USD per rupee.
    expect(lines[0]!.reporting).toMatchObject({ currency: "USD", rate: "0.0119445772", rateType: "spot", rateDate: "2026-10-06", rateSource: "HDFC treasury file" });
    expect(lines.reduce((t, l) => t + BigInt(l.reporting!.amount), 0n)).toBe(0n);
    // ₹10,000 = $119.45; each fee $39.82 rounded up from 39.815…, so the one rounded furthest comes down a cent to balance.
    expect(lines.map((l) => l.reporting!.amount)).toEqual(["11945", "-3981", "-3982", "-3982"]);
    expect(lines.map((l) => l.reporting!.rateId)).toEqual(Array(4).fill(lines[0]!.reporting!.rateId));
  });

  it("FIN-FX-02 a dollar invoice in a pound unit reporting in dollars: the original is dollars, the reporting amount is those same dollars", async () => {
    await post("uk", "2026-10-16", [L("BANK", 100_000n), L("OPENING", -100_000n)]);
    const j = await post("uk", "2026-10-16", [L("DEBTORS", 77_778n, { partyId: "acme-us-uk", fx: { currency: "USD", amount: "100000", kind: "transaction" } }), L("FEES", -77_778n)]);
    const [d, f] = (await cell.gl.state(T, "uk")).journals.get(j)!.lines;
    // USD to GBP through the EUR pivot on 16 October: (1 / 1.08) x 0.84 = 0.7777777778.
    expect(d!.fx).toMatchObject({ currency: "USD", amount: "100000", rate: "0.7777777778", rateSource: "ECB", rateDate: "2026-10-16" });
    expect(d!.fx!.rateId).toContain("+");
    expect(d!.reporting).toMatchObject({ currency: "USD", amount: "100000" });
    expect(f!.reporting).toMatchObject({ currency: "USD", amount: "-100000" });
  });

  it("FIN-FX-02 no approved rate for the date: the posting is refused, naming the rate to add", async () => {
    await expect(post("inr", "2026-10-14", [L("BANK", 1_000n), L("FEES", -1_000n)])).rejects.toThrow(/no approved spot rate for INR\/USD on 2026-10-14/);
    // A unit that reports in its functional currency and posts no foreign amount needs no rate.
    await post("plain", "2025-12-30", [L("BANK", 1_000n), L("OPENING", -1_000n)]);
  });

  it("FIN-FX-02 a reversal keeps the original rates, negated; nothing is recomputed when rates change later", async () => {
    const j = await post("inr", "2026-10-05", [L("BANK", 500_000n), L("FEES", -500_000n)]);
    const before = await line("inr", j);
    await rates([["2026-10-05", "USD", "INR", "90.00"]], "corrected bank file");                         // supersedes 83.70 for new lookups
    expect(await line("inr", j)).toEqual(before);
    const r = uuid();
    await cell.gl.execute(T, "inr", { kind: "ReverseJournal", journalId: j, reversalJournalId: r, reason: "duplicate" }, { principal: SU });
    const rev = await line("inr", r);
    expect(rev.reporting).toMatchObject({ ...before.reporting, amount: (-BigInt(before.reporting!.amount)).toString() });
    const fresh = await post("inr", "2026-10-05", [L("BANK", 500_000n), L("FEES", -500_000n)]);
    expect((await line("inr", fresh)).reporting).toMatchObject({ rateSource: "corrected bank file" });
    // The chain covers the reporting side: verification still holds.
    expect(await cell.gl.verify(T, "inr")).toBeNull();
  });

  it("FIN-FX-04 the unit's statements in its reporting currency: lines at their recorded rates, balances at the table's closing rate", async () => {
    await cell.settle();
    const b = await cell.reporting.fin.statements(T, "inr", { from: "2026-10-01", to: "2026-10-31", comparative: false, currency: "USD" });
    expect(b.currency).toBe("USD");
    expect(Object.values(b.statements).flatMap((s) => s.checks.filter((c) => !c.ok).map((c) => `${s.kind}: ${c.label}`))).toEqual([]);
    // Every journal of this unit carries its USD amount (FIN-FX-02), so none is re-translated.
    expect(b.translation!.journals).toMatchObject({ spot: 0, average: 0 });
    expect(b.translation!.journals.lineReporting).toBeGreaterThan(0);
    // 1 / 84.10 = 0.0118906064 USD per rupee: the closing rate of 31 October from the table.
    expect(b.translation!.closingRates).toEqual([expect.objectContaining({ date: "2026-10-31", rate: "0.0118906064", rateType: "closing" })]);
    // In its own currency the same book has no translation.
    expect((await cell.reporting.fin.statements(T, "inr", { from: "2026-10-01", to: "2026-10-31", comparative: false })).currency).toBe("INR");
    // The pound unit has no closing rate for 31 October (the last ECB rate is a fortnight old): refused, naming it.
    await expect(cell.reporting.fin.statements(T, "uk", { from: "2026-10-01", to: "2026-10-31", comparative: false, currency: "USD" }))
      .rejects.toMatchObject({ code: "fx_rate_missing", message: expect.stringMatching(/GBP\/USD closing on 2026-10-31/) });
  });
});
