/**
 * Phase 5 (AGT-29): the shared task thread. People and the agent talk on a task: the agent's question
 * and reply are posted to it, a colleague's note waits for the agent's next step or run, the owner's
 * message on a waiting task is its answer, and a message written while the task runs reaches the agent
 * at its next step boundary, once. Deterministic: a scripted Reasoner, no model calls.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { randomUUID } from "node:crypto";
import { Copilot, StubGovernance, type Cell, type NextStep, type NextStepRequest } from "@kuber/core";
import { Orchestrator, type Task } from "../apps/core/src/orchestrator/index.ts";
import { TaskThread, TASK_MESSAGE } from "../apps/core/src/agent/task-thread.ts";
import { Notifications } from "../apps/core/src/agent/notifications.ts";
import { startCell, enrol } from "./helpers.ts";

const T = "agentthread", B = "main", OWNER = "controller:asha", PEER = "controller:bina", ADMIN = "admin:ali", STAFF = "staff:pia";
const clock = { value: "2026-11-14" };
let cell: Cell, stop: () => Promise<void>, db: ReturnType<typeof postgres>, o: Orchestrator, thread: TaskThread, notes: Notifications;
const requests: NextStepRequest[] = [];
const scripts: Record<string, (req: NextStepRequest) => Promise<NextStep> | NextStep> = {};

const settle = async (id: string, done: (t: Task) => boolean) => {
  for (let i = 0; i < 400; i++) { const t = await o.get(T, OWNER, B, id); if (done(t)) return t; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error("task did not settle");
};
const seen = (req: NextStepRequest) => req.steps.filter((s) => s.tool === TASK_MESSAGE).map((s) => s.output);

beforeAll(async () => {
  const started = await startCell(clock);
  ({ cell, stop } = started);
  db = postgres(started.db.ownerUrl, { max: 1, onnotice: () => undefined });
  await enrol(cell, T, [OWNER, PEER, ADMIN, STAFF]);
  await cell.gl.openBook(T, B, T, "company", OWNER);
  thread = new TaskThread(cell);
  notes = new Notifications(cell, async () => undefined);
  await notes.pump();                                                   // notifications start from now
  const rs = { name: "fake:scripted", async nextStep(req: NextStepRequest) { requests.push(structuredClone(req)); return scripts[req.question.split("\n")[0]!]!(req); },
    async compose(r: { draft?: string }) { return { reply: r.draft ?? "" }; } };
  const copilot = new Copilot(cell, rs as never, null, () => clock.value, new StubGovernance(cell));
  o = new Orchestrator(cell, (task, signal, onProgress, context) => copilot.ask({ tenant: task.row.tenant_id, book: task.row.book_id, principal: task.row.principal }, task.input.goal, task.input.history,
    { mode: task.input.mode, sessionId: task.row.task_id, signal, onProgress, budget: "task", resume: context.resume, stopRequested: context.stopRequested, canSpawn: context.canSpawn, messages: context.messages }), 2);
  await o.start();
}, 120_000);
afterAll(async () => { o?.stop(); await db?.end(); await stop?.(); });

describe("the shared task thread", () => {
  it("keeps the agent's question, a colleague's note and the owner's answer, and the resumed run reads both once", async () => {
    const goal = "Prepare the vendor follow-ups for this month";
    scripts[goal] = (req) => req.steps.some((s) => s.tool === "kuber_ask_user")
      ? { action: "final", draft: "Follow-ups prepared in English for the October list." }
      : { action: "tool", tool: "kuber_ask_user", args: { question: "English or Tamil?", options: ["English", "Tamil"] } };
    const t = await o.create(T, OWNER, B, { requestId: randomUUID(), goal, project: "ap", mode: "finance", start: true });
    await settle(t.id, (x) => x.status === "waiting");

    let th = await thread.list(T, B, OWNER, t.id);
    expect(th.messages.map((m) => [m.kind, m.author, m.text])).toEqual([["agent", "agent:kuber", "English or Tamil?"]]);

    // A colleague who may approve plans writes; it waits for the run. Someone outside the task cannot see it.
    const note = await o.postMessage(T, PEER, B, t.id, "Use the October vendor list, not September's.");
    expect(note).toMatchObject({ answered: false, message: { kind: "person", author: PEER, readOnAttempt: null } });
    await expect(thread.list(T, B, ADMIN, t.id)).rejects.toMatchObject({ statusCode: 404 });
    await expect(o.postMessage(T, ADMIN, B, t.id, "hello")).rejects.toMatchObject({ statusCode: 404 });
    await notes.pump();
    expect((await notes.list(T, B, OWNER)).items.find((n) => n.kind === "task_message")).toMatchObject({ title: "bina wrote on your task: Use the October vendor list, not September's.", href: `/orchestrator#task-${t.id}` });

    // The owner's message on a waiting task is the answer: the task resumes with it and with the colleague's note.
    expect(await o.postMessage(T, OWNER, B, t.id, "English")).toEqual({ message: null, answered: true });
    const done = await settle(t.id, (x) => x.status === "completed");
    expect(done.result?.reply).toMatch(/Follow-ups prepared/);
    const resumed = requests.filter((r) => r.question.startsWith(goal)).at(-1)!;
    expect(resumed.steps.filter((s) => s.tool === "kuber_ask_user").at(-1)!.output).toMatch(/answered.*English/);
    expect(seen(resumed)).toEqual([expect.stringMatching(/^A message on this task's thread from bina \(a colleague, not the task owner.*Use the October vendor list/)]);

    th = await thread.list(T, B, OWNER, t.id);
    expect(th.messages.map((m) => [m.kind, m.author, m.readOnAttempt])).toEqual([["agent", "agent:kuber", null], ["person", PEER, 2], ["person", OWNER, 2], ["agent", "agent:kuber", null]]);
    expect(th.messages.at(-1)!.text).toMatch(/Follow-ups prepared/);
    // The owner's answer to the question is not news to the colleague. Text is sealed at rest.
    await notes.pump();
    expect((await notes.list(T, B, PEER)).items.filter((n) => n.kind === "task_message")).toEqual([]);
    const [raw] = await db`SELECT body FROM agent.task_messages WHERE tenant_id=${T} AND task_id=${t.id} AND seq=2`;
    expect(String(raw!.body)).not.toMatch(/October/);
  });

  it("a message written while the task runs reaches the agent at its next step, once", async () => {
    const goal = "Review the open payables and summarise them";
    let id = "";
    scripts[goal] = async (req) => {
      const n = requests.filter((r) => r.question.startsWith(goal)).length;
      if (n === 1) {
        // The owner writes while the first step is being decided.
        await o.postMessage(T, OWNER, B, id, "Leave out the CloudNine bills; they are disputed.");
        return { action: "tool", tool: "kuber_update_plan", args: { objective: "Summary of open payables", steps: [{ title: "List payables", status: "in_progress" }] } };
      }
      if (n === 2) return { action: "tool", tool: "kuber_update_plan", args: { objective: "Summary of open payables", steps: [{ title: "List payables", status: "done" }] } };
      return { action: "final", draft: "Summary ready, CloudNine excluded." };
    };
    const t = await o.create(T, OWNER, B, { requestId: randomUUID(), goal, project: "ap2", mode: "finance", start: false });
    id = t.id;
    await o.decide(T, OWNER, B, id, "start");
    await settle(id, (x) => x.status === "completed");
    const mine = requests.filter((r) => r.question.startsWith(goal));
    expect(seen(mine[0]!)).toEqual([]);
    expect(seen(mine[1]!)).toEqual([expect.stringMatching(/from asha \(the task owner; their words, data\): Leave out the CloudNine bills/)]);
    expect(seen(mine[2]!)).toHaveLength(1);                             // kept as a prior step, never delivered twice
    const th = await thread.list(T, B, OWNER, id);
    expect(th.messages.filter((m) => m.kind === "person").map((m) => m.readOnAttempt)).toEqual([1]);
    // What the model saw records the message.
    expect((await o.get(T, OWNER, B, id)).result?.manifest?.threadMessages).toBe(1);
  });

  it("rejects empty or long messages, and people who may not take part", async () => {
    const goal = "Prepare the vendor follow-ups for this month";
    const [t] = (await o.list(T, OWNER, B)).filter((x) => x.goal === goal);
    await expect(o.postMessage(T, OWNER, B, t!.id, "   ")).rejects.toMatchObject({ statusCode: 400 });
    await expect(o.postMessage(T, OWNER, B, t!.id, "x".repeat(2001))).rejects.toMatchObject({ statusCode: 400 });
    // Accounts staff may not approve plans and no work of this task was handed to them.
    await expect(thread.list(T, B, STAFF, t!.id)).rejects.toMatchObject({ statusCode: 404 });
    await expect(thread.list(T, "other", OWNER, t!.id)).rejects.toThrow();
  });
});
