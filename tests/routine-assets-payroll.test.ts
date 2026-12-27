import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { preview } from "../modules/agent/src/preview/assets-payroll.ts";

type Scenario = { id: string; question: string; boundary: string; checks: string[]; boundaryChecks: string[] };
const cases: Scenario[] = JSON.parse(readFileSync("capabilities/finance/routine/assets-payroll.json", "utf8"));
describe("asset and employee worksheets", () => {
  it("covers six fixed asset and seven employee tasks in poster order", () => {
    expect(cases.map(c => c.id)).toEqual([
      "FA-01", "FA-02", "FA-03", "FA-04", "FA-05", "FA-06",
      "PAY-01", "PAY-02", "PAY-03", "PAY-04", "PAY-05", "PAY-06", "PAY-07"
    ]);
  });
  for (const c of cases) {
    for (const [label, prompt, checks] of [
      ["standard", c.question, c.checks], ["exception", c.boundary, c.boundaryChecks]
    ] as const) it(c.id + " " + label, () => {
      const reply = preview(prompt);
      expect(reply).toBeTruthy();
      expect(checks.length).toBeGreaterThan(1);
      for (const token of checks) {
        if (/^\d+$/.test(token)) expect(reply).toMatch(new RegExp("(?<![\\d.])" + token + "(?!\\d|\\.\\d)"));
        else expect(reply).toContain(token);
      }
    });
  }
  // Independent worksheets use different data, counts and outcomes from the catalogue.
  it.each([
    ["Preview asset additions | Register (tag serial cost): M A 11; N B 36 | Receipt (id tag serial city cost): RR F C Delhi 16.51; RX G C Goa 16.51", ["Hold RX", "3 asset", "₹63.51"]],
    ["Capitalise equipment and installation only on certification | Invoice (id asset equipment installation training certificate readyDate): II X 76 8 3 Q 2026-04-30", ["total ₹87", "cost ₹84", "expense ₹3"]],
    ["Calculate straight-line depreciation over remaining life | Asset (id cost residual depreciation monthsLeft): Z 100.01 10 0 2", ["charge ₹45.01", "carrying amount ₹55"]],
    ["Reconcile capital work in progress | Project (id opening additions transfers ledger): Z 240 64 70 224", ["closing ₹234", "₹10 lower"]],
    ["Verify physical asset tags | Register (asset tag): B P; C Q | Scans (tag): Q; P", ["Verified 2 of 2", "Missing: none", "Unregistered: none"]],
    ["Draft an equipment disposal journal excluding fees and taxes | Disposal (asset cost depreciation proceeds approval cash): U 680 90 410 S received", ["Debit cash ₹410", "disposal loss ₹180", "Each side totals ₹680"]],
    ["Verify expense claim against paid receipts | Claim (id amount): Z 320 | Receipts (id amount): A 100; A 100; B 120 | Paid (id): none", ["supported ₹120", "duplicate ₹200", "Hold ₹200"]],
    ["Extract receipt fields and map the expense | Receipt (merchant id date type base tax total): Cafe RX 2026-04-09 meal 200 10 210 | Mapping (type code): meal FOOD", ["FOOD", "Total matches"]],
    ["Apply daily meal limits without carryover | Daily cap (amount): 800 | Meals (day amount): 02 505; 2 452; 3 150", ["Total eligible ₹950", "Hold ₹157"]],
    ["Settle travel advance | Trip (id employee advance approved returned): U Z 120 115 5", ["Fully settled"]],
    ["Reconcile payroll with ledger | Register (batch gross deductions): B 400 110 | Ledger (salary deductions payable): 400 110 291", ["net ₹290", "₹1 higher", "imbalance -₹1"]],
    ["Prepare a reimbursement proposal | Claims (id status amount paid uncertain): Y approved 950 25 0; Z approved 90 10 0", ["Include Y ₹925", "Include Z ₹80", "total ₹1005"]],
    ["Reconcile employee liabilities without netting | Payables (employee opening additions settled): E 5 3 6 | Ledger (credit): 1", ["credit ₹2", "₹1 lower"]],
  ] as [string, string[]][])("independent data %s", (prompt, expected) => {
    const reply = preview(prompt);
    for (const part of expected) expect(reply).toContain(part);
  });
  it("requires complete unambiguous inputs and respects other routing", () => {
    expect(preview("Tell me about payroll")).toBeNull();
    for (const invalid of [
      "Settle travel advance | Trip (id employee advance approved returned): T E 1 0",
      "Settle travel advance | Trip (id employee advance approved returned): T E -1 0 0",
      "Settle travel advance | Trip (id employee advance approved returned): T E 1 0 0 | Approve",
      "Calculate straight-line depreciation over remaining life | Asset (id cost residual depreciation monthsLeft): U 5 1 3 0",
      "Prepare a reimbursement proposal | Claims (id status amount paid uncertain): Y approved 950 25 0; Y approved 90 10 0",
    ]) expect(preview(invalid)).toContain("Review required");
  });
});
