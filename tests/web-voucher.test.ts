/** The Record screen's voucher model: amounts in paise, live balance, line problems, and the core request it builds. */
import { describe, expect, it } from "vitest";
import { balanceOn, blankLine, evaluate, fxMinor, fxPaise, mirrorOf, paise, rupees, template, toInput, voucherLabel } from "../apps/web/src/lib/voucher.ts";
import { toBookMinor } from "@kuber/contracts";

const accounts = [
  { account_id: "BANK", name: "Bank account", nature: "asset", is_cash_like: true },
  { account_id: "CASH", name: "Cash in hand", nature: "asset", is_cash_like: true },
  { account_id: "BIZEXP", name: "Business expenses", nature: "expense" },
  { account_id: "GSTIN", name: "GST input credit", nature: "asset" },
  { account_id: "CREDITORS", name: "Trade payables", nature: "liability", is_control: true },
  { account_id: "FEES", name: "Professional fees", nature: "income" },
];

describe("voucher model", () => {
  it("parses rupees to paise exactly and refuses what is not an amount", () => {
    expect(paise("10,000.5")).toBe(1000050n);
    expect(paise("₹ 1,18,000")).toBe(11800000n);
    expect(paise("")).toBe(0n);
    expect(paise("-5")).toBeNull();
    expect(paise("1.234")).toBeNull();
    expect(rupees(1180000n)).toBe("11,800");
    expect(rupees(1050n)).toBe("10.50");
  });

  it("templates start from the book's usual accounts", () => {
    expect(template("payment", accounts).map((l) => l.account)).toEqual(["", "BANK"]);
    expect(template("purchase", accounts).map((l) => l.account)).toEqual(["", "GSTIN", "CREDITORS"]);
  });

  it("tracks the difference, flags line problems, and balances on a chosen line", () => {
    const a = blankLine({ account: "BIZEXP", debit: "10,000" }), b = blankLine({ account: "GSTIN", debit: "1,800" }), c = blankLine({ account: "BANK", credit: "11,000" });
    const v = evaluate([a, b, c], accounts);
    expect(v.difference).toBe(80000n);
    expect(v.problems).toContain("Debits and credits differ by ₹800");
    const fixed = balanceOn([a, b, c], c.id);
    expect(fixed.find((l) => l.id === c.id)!.credit).toBe("11,800");
    expect(evaluate(fixed, accounts).problems).toEqual([]);
    const both = evaluate([blankLine({ account: "BIZEXP", debit: "1", credit: "1" }), c], accounts);
    expect([...both.lineProblems.values()]).toContain("A debit or a credit, not both");
    const control = evaluate([blankLine({ account: "BIZEXP", debit: "5" }), blankLine({ account: "CREDITORS", credit: "5" })], accounts);
    expect([...control.lineProblems.values()][0]).toMatch(/needs the customer or supplier/);
    expect(evaluate([blankLine({ account: "BIZEXP", debit: "5" }), blankLine({ account: "CREDITORS", credit: "5", party: "acme-supplies" })], accounts, [{ partyId: "acme-supplies" }]).problems).toEqual([]);
  });

  it("builds the core's journal input from the lines that carry an amount", () => {
    const input = toInput({ type: "payment", date: "2026-10-09", narration: " Rent ", reference: "INV-7",
      lines: [blankLine({ account: "BIZEXP", debit: "10,000", memo: "Oct" }), blankLine({ account: "BANK", credit: "10000" }), blankLine()] });
    expect(input).toEqual({ voucherType: "payment", date: "2026-10-09", narration: "Rent", reference: "INV-7",
      lines: [{ account: "BIZEXP", debit: "10000", memo: "Oct" }, { account: "BANK", credit: "10000" }] });
  });

  it("returns mirror the original voucher (debit ↔ credit, same party) and carry `against`", () => {
    const sale = { lines: [{ accountId: "DEBTORS", amount: "118000", partyId: "acme" }, { accountId: "FEES", amount: "-100000" }, { accountId: "GSTOUT", amount: "-18000" }] };
    const m = mirrorOf(sale);
    expect(m.map((l) => [l.account, l.debit, l.credit, l.party])).toEqual([["DEBTORS", "", "1,180", "acme"], ["FEES", "1,000", "", ""], ["GSTOUT", "180", "", ""]]);
    expect(evaluate(m, [...accounts, { account_id: "DEBTORS", name: "Trade receivables", nature: "asset", is_control: true }, { account_id: "GSTOUT", name: "GST output", nature: "liability" }], [{ partyId: "acme" }]).problems).toEqual([]);
    const input = toInput({ type: "sales_return", date: "2026-10-12", narration: "Credit note", reference: "", lines: m, against: "j-42" });
    expect(input).toMatchObject({ voucherType: "sales_return", against: "j-42" });
    expect(toInput({ type: "payment", date: "", narration: "x", reference: "", lines: m, against: "j-42" })).not.toHaveProperty("against");
    expect(template("purchase_return", accounts).map((l) => l.account)).toEqual(["CREDITORS", "", "GSTIN"]);
    expect([voucherLabel("sales_return"), voucherLabel("opening"), voucherLabel(null)]).toEqual(["Sales return", "Opening", "Journal"]);
  });
});

describe("FIN-GL-04 foreign-currency lines on the Record screen", () => {
  const fxAcc = [...accounts, { account_id: "DEBTORS", name: "Trade receivables", nature: "asset", is_control: true }];
  const parties = [{ partyId: "cust-us" }];
  it("FIN-GL-04 the screen computes a foreign line's rupees exactly as the ledger does", () => {
    for (const [amount, currency, rate] of [["10000.00", "USD", "83.50"], ["0.01", "USD", "83.415"], ["1234.56", "EUR", "90.123456"], ["150000", "JPY", "0.5562"], ["99.99", "GBP", "104.65"]] as const) {
      const minor = fxMinor(amount, currency)!;
      expect(fxPaise({ currency, amount, rate, side: "debit" })).toBe(toBookMinor(minor, currency, rate));
    }
    expect(fxMinor("1.5", "JPY")).toBeNull();
    expect(fxPaise({ currency: "USD", amount: "10", rate: "", side: "debit" })).toBeNull();
  });

  it("FIN-GL-04 an invoice in dollars balances at its rate; a settlement without a rate is left to the core to value", () => {
    const inv = [blankLine({ account: "DEBTORS", party: "cust-us", fx: { currency: "USD", amount: "10,000.00", rate: "83.50", side: "debit" } }), blankLine({ account: "FEES", credit: "8,35,000" })];
    expect(evaluate(inv, fxAcc, parties)).toMatchObject({ debits: 83_500_000n, credits: 83_500_000n, problems: [], settlesAtCarrying: false });
    expect(toInput({ type: "sales", date: "2026-10-10", narration: "Brand system", reference: "", lines: inv }).lines[0])
      .toEqual({ account: "DEBTORS", side: "debit", fx: { currency: "USD", amount: "10000.00", rate: "83.50" }, party: "cust-us" });
    const rec = [blankLine({ account: "BANK", debit: "5,02,800" }), blankLine({ account: "DEBTORS", party: "cust-us", fx: { currency: "USD", amount: "6000", rate: "", side: "credit" } })];
    expect(evaluate(rec, fxAcc, parties)).toMatchObject({ problems: [], settlesAtCarrying: true });
    expect(toInput({ type: "receipt", date: "", narration: "x", reference: "", lines: rec }).lines[1]).toEqual({ account: "DEBTORS", side: "credit", fx: { currency: "USD", amount: "6000" }, party: "cust-us" });
  });

  it("FIN-GL-04 a foreign amount only on a customer, supplier or bank line; a bad rate or amount is named on its line", () => {
    const onFees = evaluate([blankLine({ account: "FEES", fx: { currency: "USD", amount: "1", rate: "83", side: "credit" } }), blankLine({ account: "BANK", debit: "83" })], fxAcc, parties);
    expect([...onFees.lineProblems.values()]).toEqual(["A foreign amount goes on a customer, supplier or bank line"]);
    const badRate = evaluate([blankLine({ account: "BANK", fx: { currency: "USD", amount: "1", rate: "83.1234567", side: "debit" } }), blankLine({ account: "FEES", credit: "83" })], fxAcc, parties);
    expect([...badRate.lineProblems.values()][0]).toMatch(/rupees per unit/);
    const noAmount = evaluate([blankLine({ account: "BANK", fx: { currency: "USD", amount: "", rate: "83", side: "debit" } }), blankLine({ account: "FEES", credit: "83" })], fxAcc, parties);
    expect([...noAmount.lineProblems.values()][0]).toMatch(/Enter the USD amount/);
    // Balance never overwrites a foreign line.
    const lines = [blankLine({ account: "BANK", fx: { currency: "USD", amount: "1", rate: "83", side: "debit" } }), blankLine({ account: "FEES" })];
    expect(balanceOn(lines, lines[0]!.id)[0]).toEqual(lines[0]);
    expect(balanceOn(lines, lines[1]!.id)[1]).toMatchObject({ credit: "83" });
  });
});
