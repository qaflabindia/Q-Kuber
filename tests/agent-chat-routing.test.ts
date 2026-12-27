/**
 * AGT-36: the agent answers a chat turn itself, inline, by default. Only long-running work, an explicit background
 * request, an inline turn that ran out of budget, or a busy server sends work to the Orchestrator, and the reply
 * says why. Streamed chat answers carry live progress lines, then the answer.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { randomUUID } from "node:crypto";
import { Copilot, StubGovernance, buildServer, type Cell, type CopilotReply, type NextStep, type NextStepRequest, type ComposeRequest, type Reasoner } from "@kuber/core";
import { Orchestrator } from "../apps/core/src/orchestrator/index.ts";
import { InlineGate, continueSuggestion, goalOf, inlineLimits, offerBackground, routeChat } from "../apps/core/src/agent/chat-routing.ts";
import { startCell, enrol, signedInject, CORE_AUTH_SECRET } from "./helpers.ts";

const T = "chatroute", OWNER = "owner:laksh";
const clock = { value: "2026-11-16" };
let cell: Cell, stop: () => Promise<void>, cleanup: ReturnType<typeof postgres>;
const done: CopilotReply = { reply: "Done", cards: [], trace: [], engine: "fixture", answeredFrom: [], outcome: "answered", turnId: randomUUID() };

class Scripted implements Reasoner {
  readonly name = "fake:scripted";
  calls = 0;
  constructor(private script: (req: NextStepRequest, n: number) => NextStep) {}
  async nextStep(req: NextStepRequest) { return this.script(req, ++this.calls); }
  async compose(req: ComposeRequest) { return { reply: req.draft ?? "Partial view so far." }; }
}

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock).then((s) => { cleanup = postgres(s.db.ownerUrl, { max: 1, onnotice: () => undefined }); return s; }));
  await enrol(cell, T, [OWNER]);
  await cell.gl.openBook(T, "main", "chatroute", "freelancer", OWNER);
});
afterEach(async () => { await cleanup`TRUNCATE agent.orchestrator_tasks`; });
afterAll(async () => { await cleanup?.end(); await stop?.(); });

describe("routing policy", () => {
  it("answers ordinary questions inline, including multi-year reports", () => {
    for (const q of ["P&L with YoY for the last 5 years", "Sales this month", "What needs my attention?", "When did we close the books for September?",
      "What is the reconciliation status of the HDFC account?", "Show me cash and runway", "Reconcile bank to 1,30,206.50 as of 31 Oct 2026",
      "Close the month for October", "What did we spend every month this year?"]) expect(routeChat(q, "finance", null), q).toEqual({ path: "inline" });
  });
  it("answers development in the chat too; queues only explicit background asks and a busy server, with a reason", () => {
    expect(routeChat("Fix the harness module", "administration", null)).toEqual({ path: "inline" });
    expect(routeChat("Fix the harness module in the background", "administration", null)).toMatchObject({ path: "queue", reason: "background_requested" });
    expect(routeChat("Prepare the GST summary in the background", "finance", null)).toMatchObject({ path: "queue", reason: "background_requested" });
    // A question about background tasks is not an ask to run in the background (supervised run DC3, 19 Nov 2026).
    expect(routeChat("A background task was being left blocked when its check ran out of time. Check whether this is fixed.", "administration", null)).toMatchObject({ path: "inline" });
    expect(routeChat("Why are background jobs stuck?", "administration", null)).toMatchObject({ path: "inline" });
    expect(routeChat("Run this overnight", "finance", null)).toMatchObject({ path: "queue" });
    expect(routeChat("queue it please", "finance", null)).toMatchObject({ path: "queue" });
    expect(routeChat(continueSuggestion("Reconcile every bank account for October"), "finance", null)).toMatchObject({ path: "queue", reason: "background_requested" });
    expect(routeChat("Sales this month", "finance", "the server is under heavy load (3.0 per CPU)")).toMatchObject({ path: "ask", reason: "busy", message: expect.stringContaining("Shall I run this in the background") });
  });
  it("admits inline work up to the process, person and load limits", () => {
    let load = 0;
    const gate = new InlineGate({ concurrency: 3, perPerson: 2, maxLoadPerCpu: 2 }, () => load);
    const a = gate.enter("p1"), b = gate.enter("p1");
    expect(gate.busy("p1")).toMatch(/2 answers in progress/);
    expect(gate.busy("p2")).toBeNull();
    const c = gate.enter("p2");
    expect(gate.busy("p3")).toMatch(/3 answers are already running/);
    a(); a(); b(); c();
    expect(gate.active).toBe(0);
    load = 2.5; expect(gate.busy("p1")).toMatch(/heavy load/);
    expect(new InlineGate({ concurrency: 1, perPerson: 1, maxLoadPerCpu: 0 }, () => 99).busy("p1")).toBeNull();
    expect(inlineLimits({ KUBER_INLINE_CHAT_CONCURRENCY: "500", KUBER_INLINE_CHAT_PER_PERSON: "x", KUBER_INLINE_CHAT_MAX_LOAD: "0" })).toEqual({ concurrency: 256, perPerson: 2, maxLoadPerCpu: 0 });
  });
  it("asks before moving a turn that ran out of budget, and never offers when an effect is uncertain", () => {
    const q = "Explain every movement since 2021";
    expect(offerBackground(q, { ...done })).toBeNull();
    expect(offerBackground(q, { ...done, outcome: "error", stopReason: "step_limit" })).toEqual({ message: expect.stringContaining("Shall I run it in the background"), text: continueSuggestion(q) });
    expect(offerBackground(q, { ...done, outcome: "error", stopReason: "timeout" })!.message).toContain("more time");
    expect(offerBackground(q, { ...done, outcome: "error", stopReason: "tool_error" })).toBeNull();
    expect(offerBackground(q, { ...done, outcome: "error", stopReason: "step_limit", effectUncertain: true })).toBeNull();
    expect(offerBackground(q, { ...done, outcome: "error", stopReason: "step_limit", cards: [{ kind: "write", planId: "p", op: "x" } as never] })!.message).toContain("stay waiting for your approval");
    expect(goalOf(continueSuggestion(q))).toBe(q);
    expect(goalOf(q)).toBe(q);
  });
});

describe("chat endpoint", () => {
  const setup = (reasoner: Reasoner | null, gate?: InlineGate) => {
    const worker = new Orchestrator(cell, async () => done);
    const copilot = new Copilot(cell, reasoner, null, () => clock.value, new StubGovernance(cell));
    const app = buildServer(cell, { orchestrator: worker, copilot, auth: { secret: CORE_AUTH_SECRET }, clock: () => clock.value, inlineGate: gate ?? new InlineGate({ concurrency: 8, perPerson: 2, maxLoadPerCpu: 0 }) });
    const send = signedInject(app);
    const ask = (payload: Record<string, unknown>) => send({ tenant: T, principal: OWNER, method: "POST", url: `/v1/tenants/${T}/books/main/copilot`, payload: { requestId: randomUUID(), ...payload } });
    const board = async () => (await send({ tenant: T, principal: OWNER, method: "GET", url: `/v1/tenants/${T}/books/main/orchestrator` })).json().tasks as { id: string; status: string; goal: string }[];
    return { app, worker, ask, board };
  };

  it("answers a simple question in the conversation without creating a task", async () => {
    const reasoner = new Scripted(() => ({ action: "final", draft: "Here is the five-year view.", status: "complete" }) as NextStep);
    const { app, worker, ask, board } = setup(reasoner);
    try {
      const res = await ask({ text: "Tell me something interesting about my finances lately" });
      expect(res.statusCode).toBe(200);
      expect(res.json().outcome).toBe("answered");
      expect(res.json().task).toBeUndefined();
      expect(res.json().reply).toContain("five-year view");
      expect(await board()).toEqual([]);
    } finally { await app.close(); worker.stop(); }
  });

  it("streams progress lines and then the answer", async () => {
    const reasoner = new Scripted((_r, n) => (n === 1 ? { action: "tool", tool: "kuber_find_tools", args: { query: "profit" } } : { action: "final", draft: "Profit is shown.", status: "complete" }) as NextStep);
    const { app, worker, ask } = setup(reasoner);
    try {
      const res = await ask({ text: "Tell me something interesting about my finances lately", stream: true });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toContain("application/x-ndjson");
      const lines = res.body.trim().split("\n").map((l) => JSON.parse(l));
      expect(lines[0]).toEqual({ type: "route", path: "inline" });
      expect(lines.filter((l) => l.type === "progress").length).toBeGreaterThan(1);
      expect(lines.some((l) => l.type === "progress" && l.event.kind === "tool" && l.event.tool === "kuber_find_tools")).toBe(true);
      expect(lines.at(-1)).toMatchObject({ type: "answer", status: 200, answer: { outcome: "answered" } });
    } finally { await app.close(); worker.stop(); }
  });

  it("asks before running a long turn in the background, then runs each request as its own thread", async () => {
    const reasoner = new Scripted(() => ({ action: "tool", tool: "kuber_find_tools", args: { query: "anything" } }) as NextStep);
    const { app, worker, ask, board } = setup(reasoner);
    const question = "Tell me something interesting about my finances lately";
    try {
      const res = await ask({ text: question, project: "chat-main" });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.task).toBeUndefined();
      expect(body.offer).toEqual({ kind: "background", message: expect.stringContaining("Shall I run it in the background"), text: continueSuggestion(question) });
      expect(await board()).toEqual([]);
      // The person says yes: the same request becomes a thread. A second one runs beside it, not behind it.
      const yes = await ask({ text: body.offer.text, project: "chat-main" });
      expect(yes.statusCode).toBe(202);
      expect(yes.json().queued).toMatchObject({ reason: "background_requested" });
      const other = await ask({ text: "Summarise supplier spend in the background", project: "chat-main" });
      const tasks = await board();
      expect(tasks.map((t) => t.goal).sort()).toEqual([question, "Summarise supplier spend in the background"].sort());
      const projects = (await Promise.all([yes.json().task.id, other.json().task.id].map((id: string) => worker.get(T, OWNER, "main", id)))).map((t) => t.project);
      expect(new Set(projects).size).toBe(2);
      expect(projects).not.toContain("chat-main");
      // Both threads can be worked on at the same time.
      const claimed = [await worker.claim(), await worker.claim()];
      expect(claimed.every(Boolean)).toBe(true);
    } finally { await app.close(); worker.stop(); }
  });

  it("asks before queueing when the server is busy, and queues only on yes or an explicit background request", async () => {
    const { app, worker, ask, board } = setup(null, new InlineGate({ concurrency: 8, perPerson: 2, maxLoadPerCpu: 1 }, () => 4));
    try {
      const busy = await ask({ text: "Sales this month" });
      expect(busy.statusCode).toBe(200);
      expect(busy.json().task).toBeUndefined();
      expect(busy.json().offer).toMatchObject({ kind: "background", text: continueSuggestion("Sales this month") });
      expect(await board()).toEqual([]);
      const yes = await ask({ text: busy.json().offer.text });
      expect(yes.statusCode).toBe(202);
      const streamed = await ask({ text: "Reconcile the HDFC bank account for October in the background", stream: true });
      const last = JSON.parse(streamed.body.trim().split("\n").at(-1)!);
      expect(last).toMatchObject({ type: "answer", status: 202, answer: { outcome: "queued", queued: { reason: "background_requested" } } });
      expect(await board()).toHaveLength(2);
    } finally { await app.close(); worker.stop(); }
  });

  it("without an Orchestrator every turn is answered inline", async () => {
    const copilot = new Copilot(cell, null, null, () => clock.value, new StubGovernance(cell));
    const app = buildServer(cell, { copilot, auth: { secret: CORE_AUTH_SECRET }, clock: () => clock.value });
    try {
      const res = await signedInject(app)({ tenant: T, principal: OWNER, method: "POST", url: `/v1/tenants/${T}/books/main/copilot`, payload: { text: "Reconcile the HDFC bank account" } });
      expect(res.statusCode).toBe(200);
      expect(res.json().task).toBeUndefined();
    } finally { await app.close(); }
  });
});

import { continueSuggestion as carry, goalOf as goalFrom } from "../apps/core/src/agent/chat-routing.ts";
describe("a request moved to the background keeps its whole text", () => {
  it("carries a long request intact, within the copilot's limit", () => {
    const long = "Development task: " + "build the GST tools and propose the change. ".repeat(30);
    const goal = goalFrom(carry(long));
    expect(goal.length).toBeGreaterThan(300);
    expect(goal).toBe(long.replace(/\s+/g, " ").trim().slice(0, goal.length));
    expect(carry(long).length).toBeLessThanOrEqual(2000);
  });
});
