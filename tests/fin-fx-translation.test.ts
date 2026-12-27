/**
 * FIN-FX-04: a unit's statements presented in its reporting currency (IAS 21.39 / Ind AS 21 / ASC 830-30 / FRS 102 s.30):
 * assets and liabilities at the closing rate, income, expenses and equity at the rates of their dates, the difference in
 * the foreign currency translation reserve; the five statements and their checks computed by the same evaluators.
 */
import { describe, expect, it } from "vitest";
import {
  CTA_ACCOUNT, FRAMEWORKS, MemoryLedgerData, TranslatedLedgerData, computeStatements, loadFixture, loadMappings, mappingFor, reserveTag,
  type LedgerFixture, type RateFn, type StatementBundle,
} from "@kuber/reporting";

const mappings = loadMappings();
const ACCOUNTS = [
  { accountId: "BANK", name: "Bank", nature: "asset", taxonomyTag: "BS.cash" },
  { accountId: "CAP", name: "Share capital", nature: "equity", taxonomyTag: "BS.share_capital" },
  { accountId: "RE", name: "Retained earnings", nature: "equity", taxonomyTag: "BS.reserves" },
  { accountId: "SALES", name: "Sales", nature: "income", taxonomyTag: "PL.revenue" },
  { accountId: "EXP", name: "Expenses", nature: "expense", taxonomyTag: "PL.other_expenses" },
];
const j = (journalId: string, date: string, lines: [string, string][], voucherType?: string) => ({ journalId, date, ...(voucherType ? { voucherType } : {}), lines: lines.map(([accountId, amount]) => ({ accountId, amount })) });
const small: LedgerFixture = { accounts: ACCOUNTS, journals: [
  j("cap", "2026-04-01", [["BANK", "100000000"], ["CAP", "-100000000"]]),          // ₹10,00,000.00 at 0.012 = $12,000.00
  j("sale", "2026-04-15", [["BANK", "50000000"], ["SALES", "-50000000"]]),         // ₹5,00,000.00 at 0.0125 = $6,250.00
  j("exp", "2026-04-20", [["EXP", "20000000"], ["BANK", "-20000000"]]),            // ₹2,00,000.00 at 0.0125 = $2,500.00
] };
/** USD per rupee: 0.012 until 14 April, then 0.0125; month-end closing 0.013. */
const rate: RateFn = (from, to, type, date) => {
  if (from !== "INR" || to !== "USD") return null;
  const r = type === "closing" ? (date.endsWith("-30") || date.endsWith("-31") ? "0.013" : null) : date < "2026-04-15" ? "0.012" : "0.0125";
  return r ? { rate: r, rateId: `${type}:${date}`, rateType: type, rateDate: date, rateSource: "test" } : null;
};
const book = (framework: string) => ({ framework, basis: "statutory", fiscalYearStartMonth: 4, functionalCurrency: { code: "INR", exponent: 2 } });
async function translated(fixture: LedgerFixture, framework: string, periods: { from: string; to: string }[], r: RateFn = rate): Promise<StatementBundle> {
  const mapping = mappingFor(mappings, framework);
  const data = new TranslatedLedgerData(new MemoryLedgerData(fixture), { functional: "INR", currency: "USD", rate: r, ctaTag: reserveTag(mapping) });
  return computeStatements(data, { tenantId: "t", bookId: "b", book: book(framework), mapping, periods, certifications: periods.map(() => null) });
}
const amt = (b: StatementBundle, st: keyof StatementBundle["statements"], key: string) => b.statements[st].rows.find((r) => r.key === key)?.amounts[0];
const failed = (b: StatementBundle) => Object.values(b.statements).flatMap((s) => s.checks.filter((c) => !c.ok).map((c) => `${s.kind}: ${c.label} ${c.detail ?? ""}`));

describe("FIN-FX-04 statements in the reporting currency", () => {
  it("FIN-FX-04 assets at the closing rate, profit and capital at their dates' rates, the difference in the translation reserve", async () => {
    const b = await translated(small, "IFRS", [{ from: "2026-04-01", to: "2026-04-30" }]);
    expect(b.currency).toBe("USD");
    expect(failed(b)).toEqual([]);
    // Bank ₹13,00,000.00 at 0.013 = $16,900.00; capital $12,000.00; profit $6,250.00 − $2,500.00 = $3,750.00; reserve $1,150.00.
    expect(amt(b, "cashFlow", "cf:closing-cash")).toBe("1690000");
    expect(amt(b, "cashFlow", "cf:net")).toBe("1575000");
    expect(amt(b, "cashFlow", "cf:fx")).toBe("115000");
    expect(amt(b, "equity", "eq:total:translation")).toBe("115000");
    expect(amt(b, "equity", "eq:total:closing")).toBe("1690000");
    expect(amt(b, "fundFlow", "ff:fx")).toBe("115000");
    const notes = b.statements.notes.rows.find((r) => r.key === "note:presentation")?.text ?? "";
    expect(notes).toMatch(/Presented in USD, translated from the INR functional currency/);
    expect(b.translation).toMatchObject({ from: "INR", to: "USD", reserveAccount: CTA_ACCOUNT, journals: { lineReporting: 0, spot: 3, average: 0 } });
    expect(b.translation!.closingRates).toEqual([{ date: "2026-04-30", rate: "0.013", rateType: "closing", rateSource: "test", rateId: "closing:2026-04-30" }]);
  });

  it("FIN-FX-04 a journal's own reporting amounts are used as recorded; each translated journal balances", async () => {
    const data = new TranslatedLedgerData(new MemoryLedgerData(small), { functional: "INR", currency: "USD", rate, ctaTag: null });
    const rows = await data.journals("2026-04-01", "2026-04-30", ["BANK"]);
    const by = new Map<string, bigint>();
    for (const r of rows) by.set(r.journalId, (by.get(r.journalId) ?? 0n) + r.amount);
    expect([...by.values()]).toEqual([0n, 0n, 0n]);
    expect(rows.find((r) => r.journalId === "sale" && r.accountId === "SALES")?.amount).toBe(-625000n);
    // Lines that carry their reporting amount (FIN-FX-02) keep it; nothing is recomputed.
    const base = new MemoryLedgerData(small);
    const withRep = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
      journals: async (from: string, to: string, t: string[]) => (await base.journals(from, to, t)).map((r) => (r.journalId === "sale" ? { ...r, reporting: { currency: "USD", amount: r.amount > 0n ? 600001n : -600001n } } : r)),
    });
    const d2 = new TranslatedLedgerData(withRep, { functional: "INR", currency: "USD", rate, ctaTag: null });
    expect((await d2.sums("2026-04-01", "2026-04-30")).get("SALES")).toBe(-600001n);
    expect(d2.basis).toMatchObject({ lineReporting: 1, spot: 2 });
  });

  it("FIN-FX-04 a closed year: the closing voucher empties the P&L accounts in both currencies and reserves take the translated profit", async () => {
    const closed: LedgerFixture = { accounts: ACCOUNTS, journals: [...small.journals,
      j("cv", "2027-03-31", [["SALES", "50000000"], ["EXP", "-20000000"], ["RE", "-30000000"]], "closing"),
      j("sale2", "2027-04-10", [["BANK", "10000000"], ["SALES", "-10000000"]])] };
    const r: RateFn = (from, to, type, date) => rate(from, to, type, date) ?? (type === "closing" ? { rate: "0.0128", rateId: "c", rateType: "closing", rateDate: date, rateSource: "test" } : null);
    const b = await translated(closed, "IFRS", [{ from: "2027-04-01", to: "2027-04-30" }, { from: "2026-04-01", to: "2027-03-31" }], r);
    expect(failed(b)).toEqual([]);
    const data = new TranslatedLedgerData(new MemoryLedgerData(closed), { functional: "INR", currency: "USD", rate: r, ctaTag: null });
    const at = await data.sums(null, "2027-03-31");
    expect(at.get("SALES") ?? 0n).toBe(0n);
    expect(at.get("EXP") ?? 0n).toBe(0n);
    expect(at.get("RE")).toBe(-375000n);                       // the year's translated profit, $3,750.00
    // Bank ₹13,00,000.00 at 0.013 = $16,900.00 = capital 12,000 + reserves 3,750 + translation reserve 1,150.
    expect(at.get(CTA_ACCOUNT)).toBe(-115000n);
    // A day that is not a month end has no closing rate in this table, so the rate function's fallback (0.0128) is used.
    expect((await data.sums(null, "2027-04-10")).get("BANK")).toBe(1792000n);
    expect([...at.values()].reduce((a, v) => a + v, 0n)).toBe(0n);
  });

  it("FIN-FX-04 a missing rate refuses the statements, naming the pair and the date", async () => {
    const none: RateFn = (from, to, type, date) => (type === "closing" ? null : rate(from, to, type, date));
    await expect(translated(small, "IFRS", [{ from: "2026-04-01", to: "2026-04-30" }], none)).rejects.toMatchObject({ code: "fx_rate_missing", message: expect.stringMatching(/INR\/USD closing on 2026-04-30/) });
  });

  it("FIN-FX-04 the golden book translated under every framework: every statement's checks hold", async () => {
    const golden = loadFixture("company-small") as LedgerFixture;
    // A rate that moves every day, so every check has exchange differences to account for.
    const moving: RateFn = (from, to, type, date) => {
      if (from !== "INR" || to !== "USD") return null;
      const d = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse("2024-01-01T00:00:00Z")) / 86_400_000);
      const r = (0.0115 + (d % 97) * 0.00001 + (type === "closing" ? 0.0003 : 0)).toFixed(10);
      return { rate: r, rateId: `${type}:${date}`, rateType: type, rateDate: date, rateSource: "test" };
    };
    for (const f of FRAMEWORKS) {
      const b = await translated(golden, f.label, [{ from: "2026-04-01", to: "2027-03-31" }, { from: "2025-04-01", to: "2026-03-31" }], moving);
      expect(failed(b), f.label).toEqual([]);
      expect(BigInt(amt(b, "cashFlow", "cf:fx") ?? "0"), f.label).not.toBe(0n);
    }
  });
});
