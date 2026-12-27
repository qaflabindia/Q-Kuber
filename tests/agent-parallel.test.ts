/**
 * Phase 5 (AGT-27): independent reads in one step. The model may ask for 2 to 4 reads at once; the
 * core runs them together, each authorized and screened as a single call. Plans, questions and other
 * non-read tools are never run in a batch. Deterministic: a scripted Reasoner, no model calls.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Copilot, StubGovernance, type Cell, type ComposeRequest, type NextStep, type NextStepRequest, type Reasoner } from "@kuber/core";
import { llmReasoner } from "../apps/core/src/copilot/reasoner-types.ts";
import { startCell, enrol } from "./helpers.ts";

const T = "agentpar", B = "main", CTRL = "controller:asha";
const clock = { value: "2026-11-05" };
let cell: Cell, stop: () => Promise<void>;

class Scripted implements Reasoner {
  readonly name = "fake:scripted";
  requests: NextStepRequest[] = [];
  constructor(private script: (req: NextStepRequest) => NextStep) {}
  async nextStep(req: NextStepRequest) { this.requests.push(structuredClone(req)); return this.script(req); }
  async compose(req: ComposeRequest) { return { reply: req.draft ?? "" }; }
}
const ask = (rs: Reasoner, budget: "chat" | "task" = "task") => new Copilot(cell, rs, null, () => clock.value, new StubGovernance(cell))
  .ask({ tenant: T, book: B, principal: CTRL }, "Tell me something interesting about my finances lately", [], { mode: "finance", budget });

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  await enrol(cell, T, [CTRL]);
  await cell.gl.openBook(T, B, T, "company", CTRL);
}, 120_000);
afterAll(async () => { await stop?.(); });

describe("parallel reads", () => {
  it("runs independent reads in one step and hands every result back to the model", async () => {
    const rs = new Scripted((req) => req.system.id === "copilot.checker" ? { action: "final", draft: "PASS" }
      : req.steps.length === 0 ? { action: "tools", calls: [{ tool: "kuber_accounts", args: {} }, { tool: "kuber_trial_balance", args: { asOf: "2026-10-31" } }] }
      : { action: "final", draft: "Both read.", status: "complete" });
    const r = await ask(rs);
    expect(r.trace).toEqual([{ tool: "kuber_accounts", ok: true }, { tool: "kuber_trial_balance", ok: true }]);
    const second = rs.requests.find((q) => q.system.id !== "copilot.checker" && q.steps.length > 0)!;
    expect(second.steps.map((s) => [s.tool, s.ok])).toEqual([["kuber_accounts", true], ["kuber_trial_balance", true]]);
    expect(second.steps[1]!.args).toEqual({ asOf: "2026-10-31" });
    expect(r.manifest!.steps).toHaveLength(2);                 // one model step for both reads
    expect(r.manifest!.steps[1]).toMatchObject({ priorSteps: 2, evidence: 2 });
  });

  it("keeps the model's order in the record when the first read finishes last", async () => {
    // The first read is held back at authorization, so it completes after the second. The trace, the
    // tool audit and the evidence handed back must still follow the order the model asked for.
    class SlowFirst extends StubGovernance {
      override async authorizeTool(tool: string, ctx: { tenant: string; book: string; onBehalfOf: string }) {
        if (tool === "kuber_accounts") await new Promise((r) => setTimeout(r, 150));
        return super.authorizeTool(tool, ctx);
      }
    }
    const rs = new Scripted((req) => req.system.id === "copilot.checker" ? { action: "final", draft: "PASS" }
      : req.steps.length === 0 ? { action: "tools", calls: [{ tool: "kuber_accounts", args: {} }, { tool: "kuber_trial_balance", args: { asOf: "2026-10-31" } }] }
      : { action: "final", draft: "Both read.", status: "complete" });
    const r = await new Copilot(cell, rs, null, () => clock.value, new SlowFirst(cell))
      .ask({ tenant: T, book: B, principal: CTRL }, "Tell me something interesting about my finances lately", [], { mode: "finance", budget: "task" });
    expect(r.trace).toEqual([{ tool: "kuber_accounts", ok: true }, { tool: "kuber_trial_balance", ok: true }]);
    const second = rs.requests.find((q) => q.system.id !== "copilot.checker" && q.steps.length > 0)!;
    expect(second.steps.map((s) => s.tool)).toEqual(["kuber_accounts", "kuber_trial_balance"]);
  });

  it("never batches a plan, a question or another non-read: nothing runs and the model is told to call it alone", async () => {
    const rs = new Scripted((req) => req.system.id === "copilot.checker" ? { action: "final", draft: "PASS" }
      : req.steps.length === 0 ? { action: "tools", calls: [{ tool: "kuber_accounts", args: {} }, { tool: "kuber_update_plan", args: { objective: "x", steps: [{ title: "a", status: "pending" }] } }] }
      : { action: "final", draft: "Understood.", status: "complete" });
    const r = await ask(rs);
    expect(r.trace).toEqual([]);
    const second = rs.requests.find((q) => q.system.id !== "copilot.checker" && q.steps.length > 0)!;
    expect(second.steps[0]).toMatchObject({ ok: false });
    expect(second.steps[0]!.output).toMatch(/^Not run: .*kuber_update_plan must be called on its own\. Nothing ran\./);
    // In a quick chat answer the failed step ends the turn.
    const chat = new Scripted(() => ({ action: "tools", calls: [{ tool: "kuber_accounts", args: {} }] }));
    expect((await ask(chat, "chat")).trace).toEqual([]);
  });

  it("the tool-use adapter turns several tool calls in one model turn into one parallel step", async () => {
    const provider = { name: "fake", async turn() { return { stop: "tool_use", content: [{ type: "text", text: "Reading both." }, { type: "tool_use", id: "a", name: "kuber_accounts", input: {} }, { type: "tool_use", id: "b", name: "kuber_trial_balance", input: { asOf: "2026-10-31" } }] }; } };
    const next = await llmReasoner(provider as never).nextStep({ turnId: "t", system: { id: "s", version: "1", hash: "h", text: "" }, question: "q", history: [], context: { tenant: T, book: B, today: clock.value }, tools: [], steps: [], remaining: 3 } as never);
    expect(next).toEqual({ action: "tools", calls: [{ tool: "kuber_accounts", args: {} }, { tool: "kuber_trial_balance", args: { asOf: "2026-10-31" } }] });
  });
});
