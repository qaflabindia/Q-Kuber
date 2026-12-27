import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { routineCases, routineGroups, requiredPipeline, priorityOrder } from "../capabilities/finance/routine/catalogue.ts";
import { route } from "../apps/core/src/copilot/router.ts";
import { routeChat } from "../apps/core/src/agent/chat-routing.ts";

it("preserves the ten modules, priority order, primitives and proof stages",()=>{
  expect(routineGroups.map(g=>routineCases.filter(c=>c.group===g).length)).toEqual([8,8,10,8,7,8,6,7,8,8]);
  expect(new Set(routineCases.map(c=>c.id)).size).toBe(78);
  expect(new Set(routineCases.flatMap(c=>[c.question,c.boundary])).size).toBe(156);
  expect(new Set(routineCases.map(c=>c.primitive))).toEqual(new Set(["Extraction","Validation","Classification","Matching","Reconciliation","Computation","Orchestration"]));
  expect(priorityOrder).toEqual(["TR-02","AP-01","AP-02","AR-02","TAX-01","R2R-05","R2R-06","PAY-01","R2R-01","R2R-09"]);
  expect(requiredPipeline).toEqual(["input","scope_and_period","processing","governance","output","drill_and_evidence","failure_and_recovery"]);
  for(const c of routineCases){
    expect([c.what,c.why,c.where,c.how,c.when,c.who,c.output,c.example,c.recovery,c.proof].every(t=>t.trim().length>0),c.id).toBe(true);
    expect(c.input.length).toBeGreaterThan(0);
    expect(c.process.length).toBeGreaterThan(1);
    expect(c.checks.length).toBeGreaterThan(1);
    expect(c.boundaryChecks.length).toBeGreaterThan(1);
    expect(c.verification).toBe("acceptance_required");
  }
});
it("keeps the offline Help prompts identical to the agent inputs",()=>{
  const html = readFileSync("docs/Kuber-Help-Centre.html","utf8");
  const escape=(s:string)=>s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
  for (const c of routineCases) {
    expect(html.includes('id="'+c.id+'-example">'+escape(c.question)+'</p>'),c.id).toBe(true);
    expect(html.includes('id="'+c.id+'-exception">'+escape(c.boundary)+'</p>'),c.id).toBe(true);
  }
});
it("keeps supplied examples inline even when the text mentions background work", () => {
  expect(routeChat("Read-only preview. Do not run this in the background.", "finance", "busy"))
    .toEqual({ path: "inline" });
});
it("does not route a requested centre mapping through quick capture", () => {
  const accounts = [{ id: "RENT", name: "Rent", nature: "expense" }, { id: "BANK", name: "Bank", nature: "asset", cash: true }];
  expect(route("Record INR 450 to RENT from BANK against cost centre SALES", "2026-12-22", accounts))
    .toMatchObject({ kind: "help", reason: "unrecognised" });
  expect(route("Record INR 450 to RENT from BANK", "2026-12-22", accounts)).toMatchObject({ kind: "op" });
});
it("uses dates in the question before the report selection and delegates historical comparisons intact", () => {
  const opts = { selectedPeriod: { from: "2026-12-01", to: "2026-12-31" }, postingDate: "2026-12-22" };
  const ask = (text: string) => route(text, "2026-12-22", [], opts);
  expect(ask("Show P&L for April 2026")).toMatchObject({ calls: [{ args: { from: "2026-04-01", to: "2026-04-30" } }] });
  expect(ask("Show P&L")).toMatchObject({ calls: [{ args: opts.selectedPeriod }] });
  expect(ask("Show P&L from 2026-04-01 to 2026-05-31")).toMatchObject({ calls: [{ args: { from: "2026-04-01", to: "2026-05-31" } }] });
  expect(ask("Compare P&L for April 2026 and September 2026")).toMatchObject({ kind: "help", reason: "unrecognised" });
  expect(ask("Show all-time sales")).toMatchObject({ kind: "help", reason: "unrecognised" });
  expect(ask("Show sales since April 2026")).toMatchObject({ kind: "help", reason: "unrecognised" });
});
