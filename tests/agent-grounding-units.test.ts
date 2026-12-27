/**
 * Release regression (GEN-01): a figure's unit comes from the tool field that carries it. Given
 * {"amount_paise":12345} the grounding check accepted both ₹123.45 and ₹12,345; the supervised FY2027-28
 * budget run (step 1, 26 Nov 2026) reported ₹1,15,34,17,292 for
 * 1153417292 paise (the books say ₹1,15,34,172.92). Only the correct reading may pass.
 */
import { describe, expect, it } from "vitest";
import { checkGrounding, keyUnit, toolValues } from "../apps/core/src/copilot/governance/grounding.ts";

describe("grounding: the unit travels with the source field", () => {
  it('{"amount_paise":12345} grounds ₹123.45 and refuses ₹12,345', () => {
    const out = ['{"amount_paise":12345}'];
    expect(checkGrounding("The amount is ₹123.45.", out)).toEqual({ ok: true, ungrounded: [] });
    expect(checkGrounding("The amount is ₹12,345.", out)).toEqual({ ok: false, ungrounded: ["₹12,345"] });
    expect(checkGrounding("The amount is 12345 rupees.", out).ok).toBe(false);
    expect(checkGrounding("The amount is 12345 paise.", out).ok).toBe(true);
  });

  it("the budget run's 100× figure is refused; the books' figure passes", () => {
    const out = ['[{"account":"PRODUCT","fy":"FY25-26","closing_paise":"1153417292"}]'];
    expect(checkGrounding("PRODUCT FY25-26 closed at ₹1,15,34,17,292.", out).ok).toBe(false);
    expect(checkGrounding("PRODUCT FY25-26 closed at ₹1,15,34,172.92.", out).ok).toBe(true);
  });

  it("camelCase, quoted and negative paise fields, and sums of them, keep their unit", () => {
    const out = ['{"debitPaise":"250000","creditPaise":-100000}'];
    expect(checkGrounding("Debits ₹2,500, credits ₹1,000, net ₹1,500.", out).ok).toBe(true);
    expect(checkGrounding("Debits ₹2,50,000.", out).ok).toBe(false);
    expect(checkGrounding("Net ₹1,50,000.", out).ok).toBe(false);
  });

  it("a rupee field is rupees only, and a foreign-currency field grounds no rupee figure", () => {
    expect(checkGrounding("Total ₹500.", ['{"total_inr":500}']).ok).toBe(true);
    expect(checkGrounding("Total ₹5.", ['{"total_inr":500}']).ok).toBe(false);
    expect(checkGrounding("Price ₹12.", ['{"price_usd":12}']).ok).toBe(false);
    expect(checkGrounding("Price ₹1,200.", ['{"amountUsd":"1200"}']).ok).toBe(false);
  });

  it("a number with no currency, unit or unit-bearing field grounds no money figure in either reading", () => {
    const out = ['{"balance":12345}', "PRODUCT 1153417292"];
    for (const r of ["₹12,345", "₹123.45", "₹1,15,34,17,292", "₹1,15,34,172.92"]) expect(checkGrounding(r, out), r).toMatchObject({ ok: false });
    expect(toolValues(out).money.size).toBe(0);
  });

  it("names the unit of a field", () => {
    expect(["amount_paise", "amountPaise", "paise", "closing_paise", "maxPaise"].map(keyUnit)).toEqual(Array(5).fill("paise"));
    expect(["total_inr", "totalInr", "rupees", "amount_rupees"].map(keyUnit)).toEqual(Array(4).fill("rupees"));
    expect(["price_usd", "amountUsd", "fee_eur", "cents"].map(keyUnit)).toEqual(Array(4).fill("foreign"));
    expect(["balance", "amount", "count", "praise", "cursor"].map(keyUnit)).toEqual(Array(5).fill(null));
    expect([...toolValues(['{"amount_paise":12345}']).money]).toEqual([123_450_000n]);
  });
});

/**
 * P1-8 (policy 4.7.2): an amount the checker cannot read is unverified, never a silent pass. Source value is
 * {"amount_paise":12345}, so only 123.45 rupees is correct. The wrong readings in Tamil and Devanagari used to
 * return ok because no figure was recognised.
 */
describe("grounding: an unrecognised amount is not a silent pass", () => {
  const out = ['{"amount_paise":12345}'];
  const wrong = ["12345 rupees", "₹12,345", "12345 ரூபாய்", "12345 रुपये", "१२३४५ रुपये", "₹१२,३४५"];
  const correct = ["123.45 rupees", "₹123.45", "123.45 ரூபாய்", "123.45 रुपये"];
  const verdict = (r: object) => ("ok" in r && r.ok === true) || ("unverified" in r && r.unverified === true);

  for (const text of wrong) {
    it(`refuses the wrong amount "${text}"`, () => {
      expect(checkGrounding(text, out).ok, text).toBe(false);
    });
  }

  for (const text of correct) {
    it(`accepts or flags the correct amount "${text}"`, () => {
      expect(verdict(checkGrounding(text, out)), text).toBe(true);
    });
  }

  it("keeps a reply with no numbers ok", () => {
    expect(checkGrounding("The ledger balances.", out)).toEqual({ ok: true, ungrounded: [] });
  });
});
