import { describe, it, expect } from "vitest";
import { preview } from "../modules/agent/src/preview/audit-data.ts";
import tasks from "../capabilities/finance/routine/audit-data.json" with { type: "json" };

function run(index: number, data: string) {
  const header = tasks[index]!.question.split(". Data: ")[0]!;
  return preview(header + ". Data: " + data);
}

describe("Internal controls and financial data previews", () => {
  it.each(tasks)("$id checks the normal and exception responses", task => {
    for (const [prompt, terms] of [[task.question, task.checks], [task.boundary, task.boundaryChecks]] as const) {
      const response = preview(prompt);
      for (const term of terms) expect(response?.toLowerCase()).toContain(term.toLowerCase());
    }
  });

  it("recomputes all audit checks with new identifiers, states and amounts", () => {
    expect(run(0, "B,1 | B,receipt,R,active | B,approval,Y,active | B,invoice,X,active")).toContain("Required references present");
    expect(run(1, "1 | T,-59.99,posted | X,60.01,posted")).toBe("Selected X. Absolute total ₹60.01");
    expect(run(2, "T,B | T,B,X,5,active | T,B,Y,4,active")).toContain("No unique");
    expect(run(3, "A,Kim | Kim,1,10,11:00,1,10,11:30")).toContain("Fail");
    expect(run(3, "A,Kim | Ian,1,10,11:30,1,10,11:00")).toContain("Fail");
    expect(run(4, "Q,required,waived,Auditor")).toContain("1/1");
    expect(run(5, "0.05 | X,100,100.05 | Y,100,99.94")).toBe("Y signed -₹0.06 absolute ₹0.06");
    expect(run(6, "A,M,1,N,2")).toBe("A distinct people");
    expect(run(7, "2024-03-01 | Q,open,2024-02-28,Ian")).toContain("2 days overdue");
  });

  it("recomputes all data checks with new sources", () => {
    expect(run(8, "Ops,Value,F,detail,-1.05 | Ops,Amount,B,detail,3.30")).toContain("Total ₹2.25");
    expect(run(9, "B,2025-02,1,1 | P,B,2025-02-28,posted,45 | Q,B,2025-03-01,posted,32")).toBe("Documents P. Count 1. Total ₹45");
    expect(run(10, "A,11.50,Y | B,18.49,Y")).toBe("Y ₹29.99");
    expect(run(11, "60+90 | Z,Sun,60")).toBe("Z valid");
    expect(run(12, "X,John,x3-z | Y,Jan,X 3Z")).toBe("X3Z duplicates X, Y");
    expect(run(13, "0001,29/02/2024,(0.25) | 02,01/03/2024,0.26")).toContain("Accepted net ₹0.01");
    expect(run(14, "ERP,K,10 | ledger,K,12")).toContain("net -₹2");
    expect(run(15, "Y,6,approved | Ari,no,yes | Kim,yes,no")).toBe("Y version 6. Kim hold, outside approved list");
  });

  it("does not answer unsupported or incomplete instructions with a partial total", () => {
    expect(preview("Show customer ledger")).toBeNull();
    expect(run(8, "Ops,Value,F,detail,10 | Ops,Value,B,detail")).toContain("Review required");
    expect(run(5, "10 | S,not-money,23")).toContain("Review required");
  });
});
