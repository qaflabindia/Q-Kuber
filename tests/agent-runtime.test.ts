/**
 * Agent runtime (AGT-17): the mandate built from identity, the tool index filtered by it, the task
 * plan, ask-and-wait with a sealed checkpoint and resume (also on another worker and after the books
 * change), stop at a step boundary, and budgets by task class. Deterministic: a scripted Reasoner,
 * no model calls.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { randomUUID } from "node:crypto";
import { uuid } from "@kuber/contracts";
import { Copilot, StubGovernance, type Cell, type ComposeRequest, type NextStep, type NextStepRequest, type Reasoner } from "@kuber/core";
import { Orchestrator, type Task } from "../apps/core/src/orchestrator/index.ts";
import type { CopilotProgress } from "../apps/core/src/copilot/index.ts";
import { buildMandate, mandateAdmits, renderMandate } from "../apps/core/src/agent/mandate.ts";
import { BUDGETS, CORE_FINANCE_TOOLS, RUNTIME_TOOLS, searchTools, checkpointSteps } from "../apps/core/src/agent/runtime-tools.ts";
import { startCell, enrol } from "./helpers.ts";

const T = "agentrt", B = "main", STAFF = "staff:pia", TREASURER = "treasurer:ravi", CONTROLLER = "controller:asha", OWNER = "owner:laksh";
const clock = { value: "2026-11-05" };
let cell: Cell, stop: () => Promise<void>, cleanup: ReturnType<typeof postgres>;
const GOAL = "Tell me something interesting about my finances lately";

class Scripted implements Reasoner {
  readonly name = "fake:scripted";
  requests: NextStepRequest[] = [];
  constructor(private script: (req: NextStepRequest, n: number) => NextStep | Promise<NextStep>) {}
  async nextStep(req: NextStepRequest) { this.requests.push(structuredClone(req)); return this.script(req, this.requests.length); }
  async compose(req: ComposeRequest) { return { reply: req.draft ?? "" }; }
}
const post = (narration: string) => cell.gl.execute(T, B, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-11-04", narration, voucherType: "journal",
  lines: [{ accountId: "BANK", amount: "100000", dimensions: {} }, { accountId: "FEES", amount: "-100000", dimensions: {} }] }, { principal: OWNER });

beforeAll(async () => {
  const started = await startCell(clock);
  ({ cell, stop } = started);
  cleanup = postgres(started.db.ownerUrl, { max: 1, onnotice: () => undefined });
  await enrol(cell, T, [OWNER, STAFF, TREASURER, CONTROLLER]);
  await cell.gl.openBook(T, B, "agentrt", "freelancer", OWNER);
  await post("Opening fees");
  await cell.settle();
});
afterEach(async () => { await cleanup`TRUNCATE agent.orchestrator_tasks`; });
afterAll(async () => { await cleanup?.end(); await stop?.(); });

describe("mandate", () => {
  it("states each role's authority, duties and hand-offs from identity", async () => {
    const staff = await buildMandate(cell, { tenant: T, book: B, principal: STAFF });
    expect(staff).toMatchObject({ role: "staff", roleTitle: "Accounts staff (maker)", approvalLimit: "none", instanceOperator: false });
    expect(staff.actions).toContain("plan.prepare");
    expect(staff.actions).not.toContain("plan.approve");
    expect(staff.actions).not.toContain("bank.manage");
    expect(staff.text).toContain("They cannot approve plans");
    expect(staff.text).toContain("bank-detail verification and payment release: Treasurer");
    expect(staff.hash).toMatch(/^[0-9a-f]{64}$/);

    const treasurer = await buildMandate(cell, { tenant: T, book: B, principal: TREASURER });
    expect(treasurer.role).toBe("treasurer");
    expect(treasurer.approvalLimit).not.toBe("none");
    expect(treasurer.actions).toEqual(expect.arrayContaining(["plan.approve", "bank.manage", "payments.export"]));
    expect(treasurer.text).toMatch(/They approve the plans you prepare for them themself/);
    expect(treasurer.text).toMatch(/no second approver is needed/);
    expect(treasurer.text).not.toContain("They never approve their own plans");
    expect(treasurer.hash).not.toBe(staff.hash);
    // With a second approver required, the mandate says so.
    await cell.identity.setSettings(T, TREASURER, { soloOwner: false, sodLimitPaise: null, requireSecondApprover: true });
    try {
      const strict = await buildMandate(cell, { tenant: T, book: B, principal: TREASURER });
      expect(strict.text).toMatch(/They may approve plans prepared by someone else/);
      expect(strict.text).toContain("They never approve their own plans");
      expect(strict.hash).not.toBe(treasurer.hash);
    } finally { await cell.identity.setSettings(T, TREASURER, { soloOwner: false, sodLimitPaise: null, requireSecondApprover: false }); }

    await expect(buildMandate(cell, { tenant: T, book: B, principal: "staff:stranger" })).rejects.toMatchObject({ statusCode: 403 });
  });

  it("renders a numeric approval limit in rupees and admits tools only within the mandate", () => {
    const text = renderMandate({ principal: "treasurer:x", displayName: "X", role: "treasurer", roleTitle: "Treasurer", book: B, books: [B], actions: ["read", "plan.prepare", "plan.approve"],
      instanceOperator: false, duties: ["Keep the cash forecast"], handOff: [], approvalLimit: "50000000", delegations: [{ action: "plan.approve", maxPaise: "1000050", validTo: "2026-12-31" }], openWork: [{ label: "plans waiting for approval", count: 2 }] });
    expect(text).toContain("up to ₹5,00,000 each in this book");
    expect(text).toContain("plan.approve up to ₹10,000.50 until 2026-12-31");
    expect(text).toContain("Open work now: plans waiting for approval 2");
    expect(mandateAdmits({ actions: ["read", "instance.manage"], instanceOperator: false }, "instance.manage")).toBe(false);
    expect(mandateAdmits({ actions: ["read", "instance.manage"], instanceOperator: true }, "instance.manage")).toBe(true);
    expect(mandateAdmits({ actions: ["read"], instanceOperator: false }, "plan.prepare")).toBe(false);
  });
});

describe("one runtime with a filtered tool index", () => {
  it("offers runtime tools and the everyday reads first, passes the mandate, and loads more tools on demand", async () => {
    const rs = new Scripted((req, n) => n === 1 ? { action: "tool", tool: "kuber_find_tools", args: { query: "record journal entry" } }
      : n === 2 ? { action: "tool", tool: "kuber_find_tools", args: { query: "bash shell command repository file" } } : { action: "final", draft: "Done looking." });
    const r = await new Copilot(cell, rs, null, () => clock.value, new StubGovernance(cell)).ask({ tenant: T, book: B, principal: STAFF }, GOAL);
    expect(r.outcome).toBe("answered");
    expect(r.mandate).toMatchObject({ role: "staff", approvalLimit: "none" });
    const first = rs.requests[0]!.tools.map((t) => t.name);
    expect(first).toEqual(expect.arrayContaining(["kuber_update_plan", "kuber_find_tools", "kuber_trial_balance"]));
    expect(first).not.toContain("kuber_ask_user");                      // a chat answer cannot wait for the person
    expect(first).not.toContain("kuber_record");                        // found on demand, not shown up front
    expect(first.filter((name) => !RUNTIME_TOOLS.has(name)).every((name) => CORE_FINANCE_TOOLS.has(name))).toBe(true);
    expect(rs.requests[0]!.mandate).toContain("Accounts staff (maker)");
    expect(rs.requests[0]!.system.text).toContain("## Your mandate");
    // the found tool is callable on the next step; development tools are outside a staff mandate and never found
    expect(rs.requests[1]!.tools.map((t) => t.name)).toContain("kuber_record");
    const found = JSON.parse(rs.requests[2]!.steps[1]!.output.replace(/^<<UNTRUSTED DATA[^\n]*\n|\n?<<END[^\n]*$/g, "") || "[]") as { name: string }[];
    expect(found.map((t) => t.name)).not.toEqual(expect.arrayContaining(["kuber_bash"]));
    expect(rs.requests[2]!.tools.map((t) => t.name)).not.toContain("kuber_bash");
  });

  it("token plan, phase 2: each step's catalogue starts with the previous step's, found tools appended", async () => {
    const rs = new Scripted((req, n) => n === 1 ? { action: "tool", tool: "kuber_find_tools", args: { query: "record journal entry" } }
      : n === 2 ? { action: "tool", tool: "kuber_find_tools", args: { query: "bank reconciliation" } }
      : n === 3 ? { action: "tool", tool: "kuber_find_tools", args: { query: "record journal entry" } } : { action: "final", draft: "Done looking." });
    await new Copilot(cell, rs, null, () => clock.value, new StubGovernance(cell)).ask({ tenant: T, book: B, principal: STAFF }, GOAL);
    const lists = rs.requests.map((r) => r.tools.map((t) => JSON.stringify(t)));
    expect(lists.length).toBe(4);
    for (let i = 1; i < lists.length; i++) expect(lists[i]!.slice(0, lists[i - 1]!.length)).toEqual(lists[i - 1]);
    expect(lists[2]!.length).toBeGreaterThan(lists[1]!.length);          // the second search added tools at the end
    expect(lists[3]).toEqual(lists[2]);                                   // searching again for found tools changes nothing
  });

  it("ranks tools by name and description", () => {
    const tool = (name: string, description: string) => ({ name, title: name, description, readOnly: true, inputSchema: {}, run: async () => ({ text: "" }) });
    const hits = searchTools([tool("kuber_cash_position", "Cash today"), tool("kuber_reconcile", "Prepare a bank reconciliation"), tool("kuber_ledger", "Ledger lines")], "bank reconcile");
    expect(hits.map((t) => t.name)).toEqual(["kuber_reconcile"]);
  });

  it("sets budgets by task class", async () => {
    expect(BUDGETS).toMatchObject({ chat: { steps: 8 }, task: { steps: 24 }, job: { steps: 40 } });
    const events: CopilotProgress[] = [];
    const rs = new Scripted(() => ({ action: "final", draft: "Nothing to add." }));
    await new Copilot(cell, rs, null, () => clock.value, new StubGovernance(cell)).ask({ tenant: T, book: B, principal: STAFF }, GOAL, [], { budget: "task", onProgress: (e) => events.push(e) });
    expect(events.find((e) => e.kind === "start")).toMatchObject({ stepLimit: 24 });
    expect(rs.requests[0]!.tools.map((t) => t.name)).toContain("kuber_ask_user");
  });

  it("keeps a resumed segment's history bounded", () => {
    const steps = Array.from({ length: 40 }, (_, i) => ({ tool: "kuber_accounts", args: {}, ok: true, output: "x".repeat(i === 39 ? 9000 : 10) }));
    const kept = checkpointSteps(steps);
    expect(kept).toHaveLength(24);
    expect(kept.at(-1)!.output.length).toBe(4000);
  });
});

describe("plan, questions, resume and stop", () => {
  const PLAN = { objective: "Review this month's fees", steps: [{ title: "Read the fees ledger", status: "in_progress" }, { title: "Summarise", status: "pending" }] };

  it("records a visible plan and reports it as progress", async () => {
    const events: CopilotProgress[] = [];
    const rs = new Scripted((_req, n) => n === 1 ? { action: "tool", tool: "kuber_update_plan", args: PLAN }
      : n === 2 ? { action: "tool", tool: "kuber_update_plan", args: { ...PLAN, steps: PLAN.steps.map((s) => ({ ...s, status: "done" })) } } : { action: "final", draft: "Reviewed." });
    const r = await new Copilot(cell, rs, null, () => clock.value, new StubGovernance(cell)).ask({ tenant: T, book: B, principal: STAFF }, GOAL, [], { budget: "task", onProgress: (e) => events.push(e) });
    expect(r.outcome).toBe("answered");
    expect(r.plan?.steps.every((s) => s.status === "done")).toBe(true);
    expect(events.filter((e) => e.kind === "plan_update")).toHaveLength(2);
    expect(r.answeredFrom).not.toContain("kuber_update_plan");
  });

  it("asks, waits with a checkpoint, and resumes with the answer; changed books are flagged", async () => {
    const copilot = new Copilot(cell, new Scripted((_req, n) => n === 1 ? { action: "tool", tool: "kuber_update_plan", args: PLAN }
      : n === 2 ? { action: "tool", tool: "kuber_accounts", args: {} }
      : { action: "tool", tool: "kuber_ask_user", args: { question: "Which month should I review?", options: ["October", "November"] } }), null, () => clock.value, new StubGovernance(cell));
    const who = { tenant: T, book: B, principal: STAFF };
    const waiting = await copilot.ask(who, GOAL, [], { budget: "task" });
    expect(waiting.waitingFor).toMatchObject({ question: "Which month should I review?", options: ["October", "November"] });
    expect(waiting.reply).toContain("Which month should I review?");
    expect(waiting.checkpoint).toMatchObject({ version: 1, mode: "finance", question: { question: "Which month should I review?" } });
    expect(waiting.checkpoint!.steps.map((s) => s.tool)).toEqual(["kuber_update_plan", "kuber_accounts", "kuber_ask_user"]);
    const { checkpoint } = waiting;

    // same books: the answer continues the work with earlier steps as context, without a "books changed" note
    const rs = new Scripted((req, n) => n === 1 ? { action: "tool", tool: "kuber_update_plan", args: { ...PLAN, steps: PLAN.steps.map((s) => ({ ...s, status: "done" })) } }
      : { action: "final", draft: `Reviewing ${req.steps.at(-2)!.output.includes("November") ? "November" : "?"}.` });
    const resumed = await new Copilot(cell, rs, null, () => clock.value, new StubGovernance(cell)).ask(who, GOAL, [], { budget: "task", resume: { checkpoint: checkpoint!, answer: "November", answeredBy: STAFF } });
    expect(resumed.outcome).toBe("answered");
    expect(resumed.reply).toBe("Reviewing November.");
    expect(resumed.plan).toMatchObject({ objective: PLAN.objective });
    expect(resumed.check).toMatchObject({ verdict: "pass" });
    const last = rs.requests[0]!.steps.at(-1)!;
    expect(last).toMatchObject({ tool: "kuber_ask_user", ok: true });
    expect(last.output).toContain("November");
    expect(last.output).not.toContain("books changed");
    expect(rs.requests[0]!.tools.map((t) => t.name)).toContain("kuber_accounts");

    // the books move on: earlier reads are no longer evidence and the model is told to read again
    await post("Another fee");
    await cell.settle();
    const rs2 = new Scripted(() => ({ action: "final", draft: "Will read again." }));
    await new Copilot(cell, rs2, null, () => clock.value, new StubGovernance(cell)).ask(who, GOAL, [], { budget: "task", resume: { checkpoint: checkpoint!, answer: "November", answeredBy: STAFF } });
    expect(rs2.requests[0]!.steps.at(-1)!.output).toContain("The books changed since these steps ran");

    // a checkpoint from the other mode is not resumed
    const wrong = await new Copilot(cell, rs2, null, () => clock.value, new StubGovernance(cell)).ask(who, GOAL, [], { budget: "task", resume: { checkpoint: { ...checkpoint!, mode: "administration" }, answer: "x", answeredBy: STAFF } });
    expect(wrong.outcome).toBe("error");
  });

  it("stops at the next step boundary when the person asks", async () => {
    let stopNow = false;
    const rs = new Scripted(() => { stopNow = true; return { action: "tool", tool: "kuber_accounts", args: {} }; });
    const r = await new Copilot(cell, rs, null, () => clock.value, new StubGovernance(cell)).ask({ tenant: T, book: B, principal: STAFF }, GOAL, [], { budget: "task", stopRequested: () => stopNow });
    expect(rs.requests).toHaveLength(1);                                 // the step in flight finished; no further step began
    expect(r.trace).toEqual([{ tool: "kuber_accounts", ok: true }]);
    expect(r.stoppedByUser).toBe(true);
    expect(r.reply).toMatch(/Stopped at your request after step 1/);
  });
});

describe("Orchestrator: waiting, answer, resume on another worker, stop", () => {
  const waitFor = async (worker: Orchestrator, id: string, done: (task: Task) => boolean) => {
    for (let attempt = 0; attempt < 400; attempt++) {
      const task = await worker.get(T, STAFF, B, id);
      if (done(task)) return task;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("task did not reach the expected state");
  };
  const worker = (script: (req: NextStepRequest, n: number) => NextStep) => {
    const rs = new Scripted(script);
    const copilot = new Copilot(cell, rs, null, () => clock.value, new StubGovernance(cell));
    return new Orchestrator(cell, (task, signal, onProgress, context) => copilot.ask({ tenant: task.row.tenant_id, book: task.row.book_id, principal: task.row.principal },
      task.input.goal, task.input.history, { mode: task.input.mode, sessionId: task.row.task_id, signal, onProgress, budget: "task", resume: context.resume, stopRequested: context.stopRequested }));
  };

  it("waits for the person's answer with a sealed checkpoint and completes after a restart", async () => {
    const first = worker((_req, n) => n === 1 ? { action: "tool", tool: "kuber_update_plan", args: { objective: "Answer the goal", steps: [{ title: "Ask", status: "in_progress" }] } }
      : { action: "tool", tool: "kuber_ask_user", args: { question: "Which customer?", options: ["Acme", "Beta"] } });
    const task = await first.create(T, STAFF, B, { requestId: randomUUID(), goal: GOAL, project: "ask", mode: "finance" });
    await first.start();
    let waiting: Task;
    try { waiting = await waitFor(first, task.id, (t) => t.status === "waiting"); } finally { first.stop(); }
    expect(waiting.question).toMatchObject({ question: "Which customer?", options: ["Acme", "Beta"] });
    expect(waiting.plan).toMatchObject({ objective: "Answer the goal" });
    expect(waiting.progress?.current).toBe("Waiting for your answer");
    expect(waiting.result?.checkpoint).toBeUndefined();               // never shown, only sealed
    const [row] = await cleanup`SELECT checkpoint, status FROM agent.orchestrator_tasks WHERE task_id=${task.id}`;
    expect(row!.checkpoint).toMatch(/^kb1\./);
    expect(row!.checkpoint).not.toContain("Which customer");

    // a waiting task holds its project: other work in the same project waits behind it
    const later = await first.create(T, STAFF, B, { requestId: randomUUID(), goal: GOAL, project: "ask", mode: "finance" });
    expect(await first.claim()).toBeNull();
    await first.decide(T, STAFF, B, later.id, "cancel");

    await expect(first.decide(T, STAFF, B, task.id, "answer", { answer: "" })).rejects.toMatchObject({ statusCode: 400 });
    await expect(first.decide(T, TREASURER, B, task.id, "answer", { answer: "Acme" })).rejects.toMatchObject({ statusCode: 404 });
    await first.decide(T, STAFF, B, task.id, "answer", { answer: "Acme" });
    await expect(first.decide(T, STAFF, B, task.id, "answer", { answer: "Acme" })).rejects.toMatchObject({ statusCode: 409 });

    // a fresh worker (as after a restart) resumes from the checkpoint
    const second = worker((req, n) => n === 1 ? { action: "tool", tool: "kuber_update_plan", args: { objective: "Answer the goal", steps: [{ title: "Ask", status: "done" }] } }
      : { action: "final", draft: req.steps.at(-2)!.output.includes("Acme") ? "Reviewed Acme." : "No answer seen." });
    await second.start();
    try {
      const done = await waitFor(second, task.id, (t) => t.status !== "queued" && t.status !== "running");
      expect(done.status).toBe("completed");
      expect(done.result?.reply).toBe("Reviewed Acme.");
      expect(done.question).toBeNull();
      expect(done.attempts).toBe(2);
    } finally { second.stop(); }
    const [after] = await cleanup`SELECT checkpoint, resume FROM agent.orchestrator_tasks WHERE task_id=${task.id}`;
    expect(after).toMatchObject({ checkpoint: null, resume: null });
  });

  it("cancels a waiting task, and stops a running task at its next step instead of cancelling it", async () => {
    const asker = worker(() => ({ action: "tool", tool: "kuber_ask_user", args: { question: "Proceed?" } }));
    const waitingTask = await asker.create(T, STAFF, B, { requestId: randomUUID(), goal: GOAL, project: "cancel", mode: "finance" });
    await asker.start();
    try { await waitFor(asker, waitingTask.id, (t) => t.status === "waiting"); } finally { asker.stop(); }
    await asker.decide(T, STAFF, B, waitingTask.id, "cancel");
    expect((await asker.get(T, STAFF, B, waitingTask.id)).status).toBe("cancelled");

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const rs = new Scripted(async () => { calls++; if (calls === 1) await gate; return { action: "tool", tool: "kuber_accounts", args: {} }; });
    const copilot = new Copilot(cell, rs, null, () => clock.value, new StubGovernance(cell));
    const runner = new Orchestrator(cell, (task, signal, onProgress, context) => copilot.ask({ tenant: T, book: B, principal: task.row.principal }, task.input.goal, [], { signal, onProgress, budget: "task", stopRequested: context.stopRequested }));
    const task = await runner.create(T, STAFF, B, { requestId: randomUUID(), goal: GOAL, project: "stop", mode: "finance" });
    await runner.start();
    try {
      await waitFor(runner, task.id, (t) => t.status === "running" && rs.requests.length === 1);
      await expect(runner.decide(T, STAFF, B, task.id, "cancel")).rejects.toMatchObject({ statusCode: 409 });
      await runner.decide(T, STAFF, B, task.id, "stop");
      expect((await runner.get(T, STAFF, B, task.id)).stopRequested).toBe(true);
      release();
      const done = await waitFor(runner, task.id, (t) => t.status !== "running");
      expect(done.status).toBe("cancelled");
      expect(done.result?.stoppedByUser).toBe(true);
      expect(done.progress?.outcome).toContain("Stopped at your request");
      expect(calls).toBe(1);
    } finally { runner.stop(); }
  });
});
