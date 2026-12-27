import { describe, expect, it } from "vitest";
import { outputNote, requestedOutput } from "../apps/core/src/copilot/output-format.js";
import { administrationReasoner } from "../apps/core/src/capabilities/administration.js";
import { CORE_ADMIN_TOOLS, RUNTIME_TOOLS } from "../apps/core/src/agent/runtime-tools.js";

describe("export requests reuse the one Excel writer", () => {
  it("recognises a request for a spreadsheet, however it is phrased", () => {
    for (const t of ["Export the P&L", "Give me the trial balance in Excel", "download the balance sheet as xlsx", "Generate an excel statement for FY 2025-26", "P&L as a spreadsheet please"])
      expect(requestedOutput(t), t).toBe("xlsx");
  });
  it("does not treat export sales or an ordinary question as a file request", () => {
    for (const t of ["What were our export sales last year?", "Show the P&L for last month", "Record export incentive received"])
      expect(requestedOutput(t), t).toBeNull();
  });
  it("tells the model the export exists and not to write code for it", () => {
    const n = outputNote("xlsx");
    expect(n).toContain("Excel");
    expect(n).toMatch(/do not write code/i);
  });
});

describe("the local development reasoner stays within the executor's limits", () => {
  it("sends at most 20 tools, development tools first, and a question of at most 8000 characters", async () => {
    let sent: { tools: { name: string }[]; question: string } | null = null;
    const cell = { codingExecutor: { assist: async (b: { tools: { name: string }[]; question: string }) => { sent = b; return { action: "final", draft: "ok" }; } } } as never;
    const r = administrationReasoner(cell)!;
    const tools = [...RUNTIME_TOOLS, ...CORE_ADMIN_TOOLS, "kuber_propose_change"].map((name) => ({ name, description: name, inputSchema: {} }));
    expect(tools.length).toBeGreaterThan(20);
    await r.nextStep({ question: "x".repeat(9000), tools, steps: [], history: [], remaining: 3, system: { text: "" } } as never);
    expect(sent!.tools.length).toBe(20);
    expect(sent!.question.length).toBe(8000);
    for (const name of [...CORE_ADMIN_TOOLS, "kuber_propose_change"]) expect(sent!.tools.map((t) => t.name)).toContain(name);
  });
});

import { developmentChecks } from "../apps/core/src/agent/checker.ts";
describe("development done-check", () => {
  it("fails a task that asked for a proposed change until kuber_propose_change succeeded", () => {
    const goal = "Make the change in sandbox project dev-x with a test, run it, and propose the change for review.";
    expect(developmentChecks(goal, [{ tool: "kuber_write_file", ok: true }])).toHaveLength(1);
    expect(developmentChecks(goal, [{ tool: "kuber_propose_change", ok: false }])).toHaveLength(1);
    expect(developmentChecks(goal, [{ tool: "kuber_propose_change", ok: true }])).toEqual([]);
    expect(developmentChecks("Where is the allowance enforced?", [])).toEqual([]);
  });
  it("shows the propose tool up front in development mode", () => {
    expect(CORE_ADMIN_TOOLS.has("kuber_propose_change")).toBe(true);
  });
});

import { writeAsked } from "../apps/core/src/copilot/index.ts";
describe("asking for a change after untrusted tool output", () => {
  it("counts development words only for a proposed code change", () => {
    expect(writeAsked("kuber_propose_change", "Build the GST tools in the sandbox and propose the change")).toBe(true);
    expect(writeAsked("kuber_record", "Build the GST tools in the sandbox and propose the change")).toBe(false);
    expect(writeAsked("kuber_record", "Record the rent invoice")).toBe(true);
    expect(writeAsked("kuber_propose_change", "Where is the allowance enforced?")).toBe(false);
  });
});

import { checkerBrief, CHECKER_BRIEF_MAX } from "../apps/core/src/agent/checker.ts";
describe("the checker brief fits the middleware's request limit", () => {
  it("stays under 4000 characters for a long development task and groups tool counts", () => {
    const plan = { objective: "o".repeat(500), deliverables: ["d".repeat(900)], doneChecks: ["c".repeat(900)], assumptions: [], steps: [] } as never;
    const ran = Array.from({ length: 80 }, (_, i) => ({ tool: i % 2 ? "kuber_repository_read" : "kuber_write_file", ok: true }));
    const brief = checkerBrief("g".repeat(2000), plan, "r".repeat(9000), ran, []);
    expect(brief.length).toBeLessThanOrEqual(CHECKER_BRIEF_MAX);
    expect(brief).toContain("kuber_repository_read ok x40");
    expect(brief).toContain("Answer given (data): rrr");
  });
});
