import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { preview } from "../modules/agent/src/preview/ap-ar-r2r.ts";

type Case = { id:string; question:string; boundary:string; checks:string[]; boundaryChecks:string[] };
const cases: Case[] = JSON.parse(readFileSync("capabilities/finance/routine/ap-ar-r2r.json","utf8"));
describe("AP, AR and R2R supplied-data previews", () => {
  it("preserves task order", () => {
    const ids = (group:string,n:number) => Array.from({length:n},(_,i) => group+"-"+String(i+1).padStart(2,"0"));
    expect(cases.map(c=>c.id)).toEqual([...ids("AP",8),...ids("AR",8),...ids("R2R",10)]);
  });
  for (const c of cases) {
    for (const [kind,prompt,checks] of [["standard",c.question,c.checks],["exception",c.boundary,c.boundaryChecks]] as const) {
      it(c.id+" "+kind, () => {
        const reply = preview(prompt);
        expect(reply).toBeTruthy();
        expect(checks.length).toBeGreaterThanOrEqual(2);
        for (const token of checks) {
          if (/^\d+$/.test(token)) expect(reply).toMatch(new RegExp("(?<![\\d.])"+token+"(?!\\d|\\.\\d)"));
          else expect(reply).toContain(token);
        }
      });
    }
  }
  // Replace source data rather than sending case IDs or expected outputs to the handler.
  const variants: [string,string,string,string][] = [
    ["AP-01","12500","899.43","gross 3149.43"],
    ["AP-02","GR-71 92","GR-71 100","All three agree"],
    ["AP-03","A V1 inv-42","A V3 INV-42","A / V3: no match"],
    ["AP-04","paper 950","paper 158.35","Coded 1608.35"],
    ["AP-05","7500","7999","statement 20799"],
    ["AP-06","15000","15200","P2 6200: propose"],
    ["AP-07","24000","25500","Open 10500"],
    ["AP-08","21000","9000","Advance left 8000"],
    ["AR-01","1250","650.50","total 4015.54"],
    ["AR-02","17500","22222.22","Unapplied 2222.22"],
    ["AR-03","Remittance: C2 X2","Remittance: C1 X1","Still open: C2 X2"],
    ["AR-04","28500","27000","Balances agree"],
    ["AR-05","2026-03-31","2026-03-30","31–60 9300"],
    ["AR-06","1900 disputed","1900 open","payment of 7500"],
    ["AR-07","units: 2","units: 4","Due 2640"],
    ["AR-08","46750","48000","unresolved 0"],
    ["R2R-01","6100 12500","6100 10000","missing debit evidence of 2500"],
    ["R2R-02","2026-02, 2026-03","2026-02","March S4-2026-03"],
    ["R2R-03","60000","120000","adjustment 3900"],
    ["R2R-04","24000","24000.25","prepaid asset 18000.19"],
    ["R2R-05","46500","47600","Unexplained 1100"],
    ["R2R-06","92000","85000","Matched INR 85000"],
    ["R2R-07","9800","10000","excess debits 500"],
    ["R2R-08","S2 1600","S2 987.23","Remaining credit 987.23"],
    ["R2R-09","Mira overdue","Mira complete","Next: Ravi"],
    ["R2R-10","160000","191000","profit 128000"]
  ];
  it.each(variants)("%s recomputes on changed inputs", (id,oldValue,newValue,expected) => {
    const q = cases.find(c => c.id===id)!.question;
    expect(q).toContain(oldValue);
    expect(preview(q.replace(oldValue,newValue))).toContain(expected);
  });
  it("refuses contradictory, malformed or ambiguous fields", () => {
    const q = cases[5]!.question;
    for (const input of [q+"; Cash limit: 10",q.replace("15000","-500"),q.replace("15000","1.232"),q.replace("P2","P1"),q.replace("9000 approved","9000 unknown")])
      expect(preview(input)).toMatch(/^Review required/);
    expect(preview("Post a journal")).toBeNull();
  });
});
