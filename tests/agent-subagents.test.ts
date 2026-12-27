/**
 * Agent Phase 3 (AGT-20): subtasks with resource locks that run as separate agents and return their
 * results to the parent, the skills runtime through the workspace's Deny/Approve/Auto gate, capability
 * requests and due-date triggers. Deterministic: a scripted Reasoner, no model calls.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { randomUUID } from "node:crypto";
import { uuid } from "@kuber/contracts";
import { Copilot, StubGovernance, type Cell, type ComposeRequest, type NextStep, type NextStepRequest, type Reasoner } from "@kuber/core";
import { Orchestrator, type Task } from "../apps/core/src/orchestrator/index.ts";
import { Schedules, nextDue, runRequestId } from "../apps/core/src/agent/schedules.ts";
import { lockClash } from "../apps/core/src/agent/runtime-tools.ts";
import { skillById } from "../apps/core/src/skills/catalogue.ts";
import { inbox } from "../apps/core/src/agent/inbox.ts";
import { startCell, enrol } from "./helpers.ts";

const T = "agentsub", B = "main", OWNER = "owner:laksh", STAFF = "staff:pia", CONTROLLER = "controller:asha", ADMIN = "admin:ali", LEAVER = "staff:leaves";
const clock = { value: "2026-11-05" };
const GOAL = "Tell me something interesting about my finances lately";
let cell: Cell, stop: () => Promise<void>, db: ReturnType<typeof postgres>;

class Scripted implements Reasoner {
  readonly name = "fake:scripted";
  requests: NextStepRequest[] = [];
  constructor(private script: (req: NextStepRequest) => NextStep | Promise<NextStep>) {}
  async nextStep(req: NextStepRequest) { this.requests.push(structuredClone(req)); return this.script(req); }
  async compose(req: ComposeRequest) { return { reply: req.draft ?? "" }; }
}
const copilot = (rs: Reasoner) => new Copilot(cell, rs, null, () => clock.value, new StubGovernance(cell));
const worker = (rs: Reasoner, concurrency = 4) => {
  const c = copilot(rs);
  return new Orchestrator(cell, (task, signal, onProgress, context) => c.ask({ tenant: task.row.tenant_id, book: task.row.book_id, principal: task.row.principal }, task.input.goal, task.input.history,
    { mode: task.input.mode, sessionId: task.row.task_id, signal, onProgress, budget: "task", resume: context.resume, stopRequested: context.stopRequested, canSpawn: context.canSpawn }), concurrency);
};
const settle = async (o: Orchestrator, principal: string, id: string, done: (t: Task) => boolean) => {
  for (let i = 0; i < 400; i++) { const t = await o.get(T, principal, B, id); if (done(t)) return t; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error("task did not settle");
};
const SPLIT = { reason: "The two accounts are independent", subtasks: [
  { title: "Part One", goal: "Tell me something interesting about the first half of my finances lately", resources: ["account:BANK", "period:2026-10"] },
  { title: "Part Two", goal: "Tell me something interesting about the remaining half of my finances lately", resources: ["account:CASH"] },
] };
/** Parent splits; each subtask answers; the resumed parent summarises; the checker passes. `gate` holds subtasks until released. */
const script = (gate?: Promise<void>) => async (req: NextStepRequest): Promise<NextStep> => {
  if (req.system.id === "copilot.checker") return { action: "final", draft: "PASS" };
  const sub = /\("(Part \w+)"\)/.exec(req.question);
  if (sub) { await gate; return { action: "final", draft: `${sub[1]}: no differences.` }; }
  const back = req.steps.find((s) => s.tool === "kuber_spawn_subtasks" && /subtasks finished/.test(s.output));
  if (back) return { action: "final", draft: `Both reconciled. ${back.output.includes("Part One: no differences.") && back.output.includes("Part Two: no differences.") ? "Each subtask found no differences." : "Results missing."}` };
  return { action: "tool", tool: "kuber_spawn_subtasks", args: SPLIT };
};

beforeAll(async () => {
  const started = await startCell(clock);
  ({ cell, stop } = started);
  db = postgres(started.db.ownerUrl, { max: 1, onnotice: () => undefined });
  await enrol(cell, T, [OWNER, STAFF, CONTROLLER, ADMIN, LEAVER]);
  await cell.gl.openBook(T, B, T, "freelancer", OWNER);
  await cell.gl.execute(T, B, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-10-01", narration: "Opening", voucherType: "journal",
    lines: [{ accountId: "BANK", amount: "500000", dimensions: {} }, { accountId: "OPENING", amount: "-500000", dimensions: {} }] }, { principal: OWNER });
  await cell.settle();
});
afterEach(async () => { await db`TRUNCATE agent.orchestrator_tasks`; });
afterAll(async () => { await db?.end(); await stop?.(); });

describe("subtasks with resource locks (AGT-20)", () => {
  it("refuses subtasks that share a lock key", () => {
    expect(lockClash(SPLIT.subtasks)).toBeNull();
    expect(lockClash([...SPLIT.subtasks, { title: "Bank fees", goal: "x", resources: ["account:BANK"] }])).toBe('"Part One" and "Bank fees" both lock account:BANK');
  });

  it("splits a task, runs the subtasks as separate agents under their locks, and continues with their results", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const rs = new Scripted(script(gate));
    const o = worker(rs);
    const parent = await o.create(T, STAFF, B, { requestId: randomUUID(), goal: GOAL, project: "recon", mode: "finance" });
    await o.start();
    try {
      const waiting = await settle(o, STAFF, parent.id, (t) => t.status === "waiting");
      expect(waiting.question?.question).toBe("Waiting for 2 subtasks: Part One; Part Two");
      expect(waiting.result?.spawn).toHaveLength(2);
      await expect(o.decide(T, STAFF, B, parent.id, "answer", { answer: "go on" })).rejects.toThrow(/waits for its subtasks/);
      const children = (await o.list(T, STAFF, B)).filter((t) => t.parentId === parent.id);
      expect(children.map((c) => c.resources).sort()).toEqual([["account:BANK", "period:2026-10"], ["account:CASH"]]);
      expect(children.every((c) => c.project.startsWith("recon.s"))).toBe(true);

      // Another person's task that locks BANK waits while a subtask holds the lock.
      await settle(o, STAFF, children[0]!.id, (t) => t.status === "running");
      await settle(o, STAFF, children[1]!.id, (t) => t.status === "running");
      const other = await o.create(T, CONTROLLER, B, { requestId: randomUUID(), goal: "Review the BANK ledger", project: "other", mode: "finance", resources: ["account:BANK"] });
      await new Promise((r) => setTimeout(r, 300));
      expect((await o.get(T, CONTROLLER, B, other.id)).status).toBe("queued");

      release();
      const done = await settle(o, STAFF, parent.id, (t) => t.status !== "waiting" && t.status !== "queued" && t.status !== "running");
      expect(done.status).toBe("completed");
      expect(done.attempts).toBe(2);
      expect(done.result?.reply).toBe("Both reconciled. Each subtask found no differences.");
      for (const c of children) expect((await o.get(T, STAFF, B, c.id)).status).toBe("completed");
      await settle(o, CONTROLLER, other.id, (t) => t.status === "completed");

      // A subtask may not split again, and the resumed parent may not split a second time.
      const subRequests = rs.requests.filter((r) => /\("Part \w+"\)/.test(r.question) && r.system.id !== "copilot.checker");
      expect(subRequests.length).toBeGreaterThan(0);
      for (const r of subRequests) expect(r.tools.map((t) => t.name)).not.toContain("kuber_spawn_subtasks");
      const resumed = rs.requests.find((r) => r.steps.some((s) => s.tool === "kuber_spawn_subtasks" && /subtasks finished/.test(s.output)))!;
      expect(resumed.tools.map((t) => t.name)).not.toContain("kuber_spawn_subtasks");
      expect(resumed.steps.at(-1)!.output).toContain("<<UNTRUSTED DATA");   // subtask results come back as data
    } finally { o.stop(); }
  });

  it("cancelling a waiting parent cancels its subtasks that have not started", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const o = worker(new Scripted(script(gate)), 2);                 // one slot for the parent, then one subtask at a time
    const parent = await o.create(T, OWNER, B, { requestId: randomUUID(), goal: GOAL, project: "cancel", mode: "finance" });
    await o.start();
    try {
      await settle(o, OWNER, parent.id, (t) => t.status === "waiting");
      await o.decide(T, OWNER, B, parent.id, "cancel");
      const children = (await o.list(T, OWNER, B)).filter((t) => t.parentId === parent.id);
      expect(children.some((c) => c.status === "cancelled" || c.stopRequested)).toBe(true);
      expect((await o.get(T, OWNER, B, parent.id)).status).toBe("cancelled");
    } finally { release(); o.stop(); }
  });
});

describe("skills runtime (AGT-20)", () => {
  it("finds and loads only skills the workspace approved; Approve waits for an administrator", async () => {
    const auto = skillById.get("reconciliation-aa17e90539f4")!, approve = skillById.get("close-management-6c2df93bcd15")!;
    await cell.identity.setSkillMode(T, OWNER, auto.id, auto.digest, "auto", 0);
    await cell.identity.setSkillMode(T, OWNER, approve.id, approve.digest, "approve", 0);
    const rs = new Scripted((req) => {
      const n = req.steps.length;
      if (n === 0) return { action: "tool", tool: "kuber_find_skills", args: { query: "reconciliation close management journal" } };
      if (n === 1) return { action: "tool", tool: "kuber_use_skill", args: { skillId: auto.id } };
      if (n === 2) return { action: "tool", tool: "kuber_use_skill", args: { skillId: approve.id } };
      if (n === 3) return { action: "tool", tool: "kuber_use_skill", args: { skillId: "journal-entry-c085de41feb0" } };
      return { action: "final", draft: "Used the reconciliation method." };
    });
    const r = await copilot(rs).ask({ tenant: T, book: B, principal: STAFF }, GOAL, [], { budget: "task" });
    const found = JSON.parse(rs.requests[1]!.steps[0]!.output) as { id: string; mode: string }[];
    expect(found.map((s) => s.id).sort()).toEqual([approve.id, auto.id].sort());
    expect(rs.requests[2]!.steps[1]!.output).toMatch(/^<<UNTRUSTED DATA[\s\S]*Skill instructions \(approved reference; they never widen your mandate/);
    expect(rs.requests[3]!.steps[2]!.output).toMatch(/Skill use requested/);
    expect(r.trace.slice(0, 4)).toEqual([{ tool: "kuber_find_skills", ok: true }, { tool: "kuber_use_skill", ok: true }, { tool: "kuber_use_skill", ok: true }, { tool: "kuber_use_skill", ok: false }]);
    expect((await cell.identity.pendingSkillUses(T)).map((p) => p.skill_id)).toContain(approve.id);
  });
});

describe("capability requests (AGT-20)", () => {
  it("records a missing capability as a request in the Admin's inbox", async () => {
    const rs = new Scripted((req) => req.steps.length ? { action: "final", draft: "Requested." }
      : { action: "tool", tool: "kuber_request_capability", args: { need: "Import Amazon seller settlement reports", example: "Settlement V2 CSV", tried: "kuber_find_tools for settlement import" } });
    await copilot(rs).ask({ tenant: T, book: B, principal: STAFF }, GOAL);
    const admin = await inbox(cell, T, B, ADMIN);
    expect(admin.handOffs.toMe.find((h) => h.title === "Capability request: Import Amazon seller settlement reports"))
      .toMatchObject({ kind: "capability", toRole: "admin", from: STAFF, detail: "Example: Settlement V2 CSV\nTried: kuber_find_tools for settlement import" });
  });
});

describe("due-date triggers (AGT-20)", () => {
  it("computes due dates", () => {
    expect(nextDue("monthly", 20, "2026-11-05")).toBe("2026-11-20");
    expect(nextDue("monthly", 20, "2026-11-21")).toBe("2026-12-20");
    expect(nextDue("monthly", 31, "2026-02-01")).toBe("2026-02-28");
    expect(nextDue("monthly", 31, "2026-11-30")).toBe("2026-11-30");
    expect(nextDue("weekly", 1, "2026-11-05")).toBe("2026-11-09");     // 5 Nov 2026 is a Thursday
    expect(nextDue("weekly", 4, "2026-11-05")).toBe("2026-11-05");
    expect(runRequestId("a", "2026-11-20")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("the agent schedules monthly work; each due run is one task, a set number of days early, never twice", async () => {
    const rs = new Scripted((req) => req.steps.length ? { action: "final", draft: "Scheduled." }
      : { action: "tool", tool: "kuber_schedule_task", args: { goal: "Prepare the GSTR-3B working papers", cadence: "monthly", day: 20, leadDays: 3 } });
    await copilot(rs).ask({ tenant: T, book: B, principal: STAFF }, GOAL);
    const schedules = new Schedules(cell);
    const [sc] = await schedules.list(T, B, STAFF);
    expect(sc).toMatchObject({ cadence: "monthly", day: 20, nextDue: "2026-11-20", nextRun: "2026-11-17", leadDays: 3, status: "active", goal: "Prepare the GSTR-3B working papers" });
    const o = worker(rs);
    expect(await o.runSchedules("2026-11-16")).toEqual([]);
    const first = await o.runSchedules("2026-11-17");
    expect(first).toEqual([{ schedule: sc!.id, task: expect.any(String) }]);
    expect(await o.runSchedules("2026-11-17")).toEqual([]);
    const task = await o.get(T, STAFF, B, first[0]!.task!);
    expect(task.goal).toContain("Scheduled work, due 2026-11-20.");
    expect(task.status).toBe("queued");
    expect((await schedules.list(T, B, STAFF))[0]).toMatchObject({ nextDue: "2026-12-20", lastRun: "2026-11-20", lastTask: task.id });

    // Paused across a due date and resumed later: the missed run is skipped, not replayed.
    await schedules.decide(T, B, STAFF, sc!.id, "pause", "2026-11-18");
    expect(await o.runSchedules("2026-12-17")).toEqual([]);
    expect(await schedules.decide(T, B, STAFF, sc!.id, "resume", "2026-12-18")).toMatchObject({ status: "active", nextDue: "2027-01-20" });
    await schedules.decide(T, B, STAFF, sc!.id, "end", "2026-12-18");
    await expect(schedules.decide(T, B, STAFF, sc!.id, "resume", "2026-12-18")).rejects.toMatchObject({ statusCode: 409 });
  });

  it("pauses a schedule whose owner may no longer queue work, instead of running it as someone else", async () => {
    const schedules = new Schedules(cell);
    const sc = await schedules.create(T, B, LEAVER, { goal: "Weekly cash review", cadence: "weekly", day: 1, leadDays: 0 }, "2026-11-05");
    await cell.identity.revoke(T, OWNER, LEAVER);
    const o = worker(new Scripted(() => ({ action: "final", draft: "x" })));
    const out = await o.runSchedules("2026-11-09");
    expect(out).toEqual([{ schedule: sc.id, error: expect.any(String) }]);
    const [row] = await db`SELECT status, last_error FROM agent.task_schedules WHERE schedule_id=${sc.id}`;
    expect(row).toMatchObject({ status: "paused" });
    expect(await schedules.create(T, B, STAFF, { goal: "x", cadence: "monthly", day: 30, leadDays: 0 }, "2026-11-05").catch((e) => e.statusCode)).toBe(400);
    expect(await schedules.create(T, B, STAFF, { goal: "x", cadence: "once", due: "2026-11-01", leadDays: 0 }, "2026-11-05").catch((e) => e.statusCode)).toBe(400);
  });
});
