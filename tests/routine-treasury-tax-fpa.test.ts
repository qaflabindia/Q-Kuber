import { describe, expect, it } from "vitest";
import { preview } from "../modules/agent/src/preview/treasury-tax-fpa.ts";
import cases from "../capabilities/finance/routine/treasury-tax-fpa.json" with { type: "json" };

describe("Treasury, tax and FP&A worksheet previews", () => {
  it.each(cases)("$id checks calculation and independent exception", c => {
    for (const [text, expected] of [[c.question, c.checks], [c.boundary, c.boundaryChecks]] as const) {
      const result = preview(text);
      expect(result).toBeTruthy();
      for (const word of expected) {
        if (/^\d+$/.test(word)) expect(result).toMatch(new RegExp("(?<![\\d.])" + word + "(?!\\d|\\.\\d)"));
        else expect(result).toContain(word);
      }
      expect(preview(text + "; Unrecognised: value")).toMatch(/Review required/);
    }
    expect(preview(c.question)).not.toEqual(preview(c.boundary));
  });

  // Different inputs and independently specified expectations guard against fixed example replies.
  it.each([
    ["Find the final bank statement. Account: B; Month: June; Index (id account month state): J1 B June final, J2 B June final", "pending"],
    ["Reconcile bank and ledger by reference and signed amount. Account: C; Opening: 30.5; Bank: X -4, Y 0.05; Ledger: X -4, Z -2", "Adjusted balance 24.55"],
    ["Reconcile bank and ledger by reference and signed amount. Account: C; Opening: 0; Bank: X -4; Ledger: X 4", "Amount mismatch"],
    ["Report available cash using same-day balances. April day: 20; Accounts (id day balance restricted): H 20 -250 0, G 20 810 15", "available 545"],
    ["Forecast cash for confirmed dates only. April days inclusive: 10 15; Opening: 10; Flows (id day signed amount): I 10 50, O 15 -10, N 16 100", "Closing 50."],
    ["Preview approved payments to verified beneficiaries. Batch: XX; Payments (id amount approval beneficiary): X 100 approved unverified, Y 0.01 approved verified", "Control total 0.01"],
    ["Translate net FX exposure to INR. Positions (currency receivable payable rate): USD 0.02 0.01 83.50", "Net INR 0.84"],
    ["Calculate a loan instalment with interest on opening principal. Loan: D; Opening: 1; Monthly percent: 0.5; Principal due: 1", "instalment 1.01"],
    ["Check the bank fee against the April tariff. Fee: C; Transfers: 2; Per transfer: 5; Tariff month: April; Charged: 8.80", "Undercharge 1.20"],
    ["Reconcile sample GST credits using stated eligibility. Claim: 20; Credits (invoice amount status): A 100 eligible, B 10 blocked", "Unclaimed 80"],
    ["Match synthetic GSTR-2B against purchases by supplier and invoice. GSTR-2B (supplier/invoice tax): X/Y 20; Purchases: X/Y 25", "Net difference -5"],
    ["Check sample TDS on fees only. Invoice: C; Fees: 120; Excluded tax: 10; Test percent: 2.5; Withheld: 4", "Excess 1"],
    ["Draft a sample return net of approved reductions and credit. Return: X; Output tax: 22; Reduction: 10 approved; Approved credit: 15", "Net -3"],
    ["Validate sample e-invoice ID, value and mandatory vehicle. Invoice (id value): Y 100; Waybill (id invoice value vehicle): Z Y 100 L1", "Checks pass"],
    ["Track sample compliance deadlines with receipt required for closure. April day: 19; Obligations (id due-day status receipt): D 21 open none", "D upcoming"],
    ["Collect sample tax notice evidence for the specified company and month. Notice: R; Company: Q; Month: April; Required: receipt; Index (id company month type): J Q April receipt", "Usable J"],
    ["Collect the latest approved budget per department. Departments: HR; Submissions (department id version amount state): HR A 8 7 approved, HR B 10 3 approved, HR C 11 6 draft", "Accepted total 3"],
    ["Compare expense actual minus budget. Centre: G; Actual: 70; Budget: 80", "-12.50%, favourable"],
    ["Flag expense variances strictly above the absolute threshold. Threshold: 7; Lines (department actual budget): X 8 1", "within threshold"],
    ["Forecast May and June revenue with monthly compounding. Template: A; April revenue: 100; Growth percent: -10", "June 81, combined 171"],
    ["Prepare a draft MIS showing operating and pre-tax profit. Pack: B; Revenue: 500; Expenses: 410; Interest: 30; Interest treatment: included", "Operating profit 120, interest 30, pre-tax profit 90"],
    ["Calculate gross profit and margin on net sales. Metric: K; Net sales: 3; Direct cost: 2", "33.33%"],
    ["Consolidate expenses removing only confirmed internal recharges. Departments: A 330, B 110; Recharges (id payer provider amount status): Y A B 20 confirmed", "Consolidated 420"],
    ["Draft two management slide headlines for revenue growth and operating margin using approved data. March revenue (pack amount state): Y 200 approved; April revenue: Z 250 approved; April operating profit: Z 10 approved", "growth 50 (25%)"],
  ])("recalculates %s", (prompt, expected) => expect(preview(prompt)).toContain(expected));

  it("rejects ambiguous, repeated or malformed inputs and leaves unrelated commands alone", () => {
    const prompt = "Calculate gross profit and margin on net sales. Metric: K; Net sales: 3; Direct cost: 2";
    expect(preview(prompt + "; Net sales: 9")).toMatch(/Review required/);
    expect(preview(prompt.replace("3", "3.001"))).toMatch(/Review required/);
    expect(preview("Pay the supplier. Amount: 3")).toBeNull();
  });
});
