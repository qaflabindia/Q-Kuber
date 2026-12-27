/**
 * KUBER_TASK_TOKEN_BUDGET: the optional limit on the fresh tokens of one agent task (14 Dec 2026). Off unless set.
 * Deterministic: a scripted Reasoner that reports usage, no model calls.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { uuid } from "@kuber/contracts";
import { Copilot, StubGovernance, type Cell, type ComposeRequest, type NextStep, type NextStepRequest, type Reasoner } from "@kuber/core";
import { Usage, budgetAnswer, taskTokenBudget } from "../apps/core/src/agent/usage.ts";
import { Orchestrator } from "../apps/core/src/orchestrator/index.ts";
import { startCell, enrol } from "./helpers.ts";

const T = "tokenbudget", B = "main", OWNER = "owner:laksh";
const GOAL = "Tell me something interesting about my finances lately";
// Each step call: 10,000 input of which 8,000 read from the cache, and 500 output: 2,500 fresh tokens.
const USAGE = { model: "m-1", tokensIn: 10_000, cacheRead: 8_000, tokensOut: 500, ms: 1 };
const clock = { value: "2026-11-05" };
let cell: Cell, stop: () => Promise<void>;

class Scripted implements Reasoner {
  readonly name = "fake:budget";
  steps = 0; composes = 0;
  async nextStep(req: NextStepRequest): Promise<NextStep> {
    if (req.phase === "check") return { action: "final", draft: "PASS", usage: USAGE } as unknown as NextStep;
    this.steps++;
    const done = req.steps.filter((s) => s.tool === "kuber_cash_position").length;
    return (done < 3 ? { action: "tool", tool: "kuber_cash_position", args: { asOf: `2026-11-0${done + 1}` }, usage: USAGE }
      : { action: "final", draft: "The cash position is in order.", usage: USAGE }) as unknown as NextStep;
  }
  async compose(req: ComposeRequest) { this.composes++; return { reply: req.draft ?? "Done." }; }
}
const copilot = (rs: Reasoner) => new Copilot(cell, rs, null, () => clock.value, new StubGovernance(cell));

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  await enrol(cell, T, [OWNER]);
  await cell.gl.openBook(T, B, T, "freelancer", OWNER);
  await cell.gl.execute(T, B, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-11-01", narration: "Opening", voucherType: "journal",
    lines: [{ accountId: "BANK", amount: "10000000", dimensions: {} }, { accountId: "OPENING", amount: "-10000000", dimensions: {} }] }, { principal: OWNER });
  await cell.settle();
});
afterAll(async () => { await stop?.(); });
afterEach(() => { vi.unstubAllEnvs(); });

async function runTask(project: string) {
  const rs = new Scripted(), c = copilot(rs);
  const worker = new Orchestrator(cell, (t, signal, onProgress, context) => c.ask({ tenant: T, book: B, principal: t.row.principal }, t.input.goal, [],
    { signal, onProgress, budget: "task", sessionId: t.row.task_id, stopRequested: context.stopRequested, ...(context.resume ? { resume: context.resume } : {}) }));
  const created = await worker.create(T, OWNER, B, { requestId: randomUUID(), goal: GOAL, project, mode: "finance" });
  const settled = async () => {
    let t = await worker.get(T, OWNER, B, created.id);
    for (let i = 0; i < 600 && (t.status === "queued" || t.status === "running"); i++) { await new Promise((r) => setTimeout(r, 25)); t = await worker.get(T, OWNER, B, created.id); }
    return t;
  };
  return { rs, worker, id: created.id, settled };
}

describe("per-task token budget", () => {
  it("reads only Yes, No or Auto as the card's answer", () => {
    expect(["Yes", " no. ", "AUTO!"].map(budgetAnswer)).toEqual(["yes", "no", "auto"]);
    expect(["", "yes but only the report", "not now", "maybe"].map(budgetAnswer)).toEqual([null, null, null, null]);
  });

  it("is off unless set to a positive whole number", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      for (const raw of ["", "  ", "0", "-5", "1.5", "lots"]) { vi.stubEnv("KUBER_TASK_TOKEN_BUDGET", raw); expect(taskTokenBudget(), raw).toBeNull(); }
      vi.stubEnv("KUBER_TASK_TOKEN_BUDGET", " 250000 ");
      expect(taskTokenBudget()).toBe(250_000);
      expect(warn.mock.calls.length).toBeLessThanOrEqual(1);
    } finally { warn.mockRestore(); }
  });

  it.each([["unset", ""], ["not reached", "1000000"]])("leaves a task as it was when the budget is %s", async (name, raw) => {
    vi.stubEnv("KUBER_TASK_TOKEN_BUDGET", raw);
    const run = await runTask(name.replace(" ", "-"));
    await run.worker.start();
    try {
      expect((await run.settled()).status).toBe("completed");
      expect(run.rs.steps).toBe(4);
    } finally { run.worker.stop(); }
  });

  /** A task that has reached a 4,000 budget after two whole steps and is showing its card. */
  async function atTheCard(project: string) {
    vi.stubEnv("KUBER_TASK_TOKEN_BUDGET", "4000");
    const run = await runTask(project);
    await run.worker.start();
    const t = await run.settled();
    expect(t.status).toBe("waiting");                                  // not stopped: it asks
    expect(t.question?.question).toContain("used 5000 fresh tokens and reached its budget of 4000");
    expect(t.question?.options).toEqual(["Yes", "No", "Auto"]);
    expect([run.rs.steps, run.rs.composes]).toEqual([2, 0]);           // two whole steps, and the card costs no model call
    expect(await new Usage(cell).taskFreshTokens(T, run.id)).toBe(5_000);
    return run;
  }
  const answer = async (run: Awaited<ReturnType<typeof runTask>>, text: string) => {
    await run.worker.decide(T, OWNER, B, run.id, "answer", { answer: text });
    return run.settled();
  };

  it("Yes allows one more budget, then asks again", async () => {
    const run = await atTheCard("card-yes");
    try {
      const t = await answer(run, "Yes");                              // allowed: 5,000 + 4,000
      expect(t.status).toBe("completed");                              // the two steps left fit; the reads came from the checkpoint
      expect(run.rs.steps).toBe(4);
    } finally { run.worker.stop(); }
  });

  it("asks again while the answer is not Yes, No or Auto, without spending", async () => {
    const run = await atTheCard("card-unclear");
    try {
      const t = await answer(run, "how much is left?");
      expect(t.status).toBe("waiting");
      expect(t.question?.options).toEqual(["Yes", "No", "Auto"]);
      expect(run.rs.steps).toBe(2);
    } finally { run.worker.stop(); }
  });

  it("No stops without a model call and keeps the work; Retry shows the card again", async () => {
    const run = await atTheCard("card-no");
    try {
      let t = await answer(run, "No");
      expect(t.status).toBe("blocked");
      expect(t.progress?.outcome).toContain("you answered No");
      expect(run.rs.steps).toBe(2);
      await run.worker.decide(T, OWNER, B, run.id, "retry");
      t = await run.settled();
      expect(t.status).toBe("waiting");
      expect(run.rs.steps).toBe(2);
    } finally { run.worker.stop(); }
  });

  it("Auto finishes without asking again", async () => {
    vi.stubEnv("KUBER_TASK_TOKEN_BUDGET", "1");
    const run = await runTask("card-auto");
    await run.worker.start();
    try {
      let t = await run.settled();
      expect(t.status).toBe("waiting");                                // a budget of 1: asked after the first step
      expect(run.rs.steps).toBe(1);
      t = await answer(run, "Auto");
      expect(t.status).toBe("completed");
      expect(run.rs.steps).toBe(4);
    } finally { run.worker.stop(); }
  });

  it("does not limit a chat answer", async () => {
    vi.stubEnv("KUBER_TASK_TOKEN_BUDGET", "1");
    const rs = new Scripted();
    await copilot(rs).ask({ tenant: T, book: B, principal: OWNER }, GOAL);
    expect(rs.steps).toBe(4);
  });
});
