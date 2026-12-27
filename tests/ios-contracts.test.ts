/**
 * Web/iOS parity (Phase 4): the native app's Decodable models must read what the core actually sends.
 * There is no Swift toolchain in CI, so this reads the Swift sources and checks every required field of
 * the agent models (tasks with their question, plan and check; the inbox; hand-offs; memory; schedules)
 * against real responses from a running core. An optional Swift field may be absent; a required one may not.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { Copilot, StubGovernance, type Cell, type NextStepRequest } from "@kuber/core";
import { Orchestrator, type Task } from "../apps/core/src/orchestrator/index.ts";
import { Collaboration } from "../apps/core/src/agent/collab.ts";
import { Schedules } from "../apps/core/src/agent/schedules.ts";
import { inbox } from "../apps/core/src/agent/inbox.ts";
import { Notifications } from "../apps/core/src/agent/notifications.ts";
import { TaskThread } from "../apps/core/src/agent/task-thread.ts";
import { startCell, enrol } from "./helpers.ts";

const T = "ioscontract", B = "main", STAFF = "staff:ios", CONTROLLER = "controller:ios";
const clock = { value: "2026-11-14" };
let cell: Cell, stop: () => Promise<void>;
const swift = (file: string) => readFileSync(new URL(`../ios/Kuber/Kuber/${file}`, import.meta.url), "utf8");
const SOURCES = swift("TaskModels.swift") + "\n" + swift("InboxModels.swift");

/** The stored properties of a Swift struct: name and whether the type is optional. Computed properties are skipped. */
export function swiftFields(source: string, name: string): { name: string; optional: boolean }[] {
  const lines = source.split("\n");
  const start = lines.findIndex((l) => new RegExp(`^(\\s*)struct ${name}\\b`).test(l));
  if (start < 0) throw new Error(`struct ${name} not found`);
  const indent = /^(\s*)/.exec(lines[start]!)![1]!.length;
  const out: { name: string; optional: boolean }[] = [];
  for (const line of lines.slice(start + 1)) {
    const lead = /^(\s*)/.exec(line)![1]!.length;
    if (line.trim() === "}" && lead === indent) break;
    if (lead !== indent + 4) continue;
    const m = /^\s*(?:let|var)\s+(\w+)\s*:\s*([^={]+?)\s*(=.*)?$/.exec(line);
    if (!m || /\{\s*$/.test(line)) continue;
    out.push({ name: m[1]!, optional: /\?$/.test(m[2]!.trim()) });
  }
  return out;
}
const conforms = (struct: string, json: Record<string, unknown>) => {
  const missing = swiftFields(SOURCES, struct).filter((f) => !f.optional && !(f.name in json)).map((f) => f.name);
  const nulls = swiftFields(SOURCES, struct).filter((f) => !f.optional && json[f.name] === null).map((f) => f.name);
  return { struct, missing, nulls };
};
const wire = <X>(x: X) => JSON.parse(JSON.stringify(x)) as Record<string, unknown> & X;

let waiting: Task, schedule: Record<string, unknown>, box: Record<string, any>, noteList: Record<string, any>, threadView: Record<string, any>;

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  await enrol(cell, T, [STAFF, CONTROLLER]);
  await cell.gl.openBook(T, B, T, "freelancer", CONTROLLER);
  const collab = new Collaboration(cell);
  await collab.handOff(T, B, STAFF, { toRole: "controller", title: "Check the October accruals", detail: "Two invoices look duplicated." });
  await collab.remember(T, B, CONTROLLER, { text: "Reports in lakhs.", scope: "person" });
  await collab.remember(T, B, STAFF, { text: "Vendor CloudNine bills monthly.", scope: "book" });
  schedule = wire(await new Schedules(cell).create(T, B, CONTROLLER, { goal: "Prepare the GST working papers", cadence: "monthly", day: 20, leadDays: 3 }, clock.value));
  // A task that plans, asks and waits: the shape a waiting task has on the wire.
  const rs = { name: "scripted", async nextStep(req: NextStepRequest) {
    return req.steps.length === 0 ? { action: "tool" as const, tool: "kuber_update_plan", args: { objective: "Follow-ups ready", doneChecks: ["Each customer listed"], steps: [{ title: "Find receipts", status: "done" }, { title: "Ask the language", status: "in_progress" }] } }
      : { action: "tool" as const, tool: "kuber_ask_user", args: { question: "English or Tamil?", options: ["English", "Tamil"] } };
  }, async compose(r: { draft?: string }) { return { reply: r.draft ?? "" }; } };
  const copilot = new Copilot(cell, rs as never, null, () => clock.value, new StubGovernance(cell));
  const o = new Orchestrator(cell, (task, signal, onProgress, context) => copilot.ask({ tenant: task.row.tenant_id, book: task.row.book_id, principal: task.row.principal }, task.input.goal, task.input.history,
    { mode: task.input.mode, sessionId: task.row.task_id, signal, onProgress, budget: "task", resume: context.resume, stopRequested: context.stopRequested, canSpawn: context.canSpawn }), 2);
  const t = await o.create(T, CONTROLLER, B, { requestId: randomUUID(), goal: "Get the customer follow-ups ready for this month", project: "ar", mode: "finance", start: true });
  await o.start();
  try {
    for (let i = 0; i < 400; i++) { waiting = await o.get(T, CONTROLLER, B, t.id); if (waiting.status === "waiting") break; await new Promise((r) => setTimeout(r, 25)); }
  } finally { o.stop(); }
  box = wire(await inbox(cell, T, B, CONTROLLER));
  const notes = new Notifications(cell, async () => undefined);
  await notes.pump();
  noteList = wire(await notes.list(T, B, CONTROLLER));
  threadView = wire(await new TaskThread(cell).list(T, B, CONTROLLER, t.id));
}, 120_000);
afterAll(async () => { await stop?.(); });

describe("iOS models read the core's agent responses", () => {
  it("the device profile the app checks its pairing with (/me)", async () => {
    // GET /v1/tenants/:tenant/me answers { ...member, permissions, ... }; DeviceProfile is in Models.swift.
    const member = (await cell.identity.members(T)).find((m) => m.principal === CONTROLLER)!;
    const me = wire({ ...member, permissions: ["read"] }) as Record<string, unknown>;
    const fields = swiftFields(swift("Models.swift"), "DeviceProfile");
    expect(fields.map((f) => f.name)).toEqual(["tenant", "principal", "role", "books", "displayName", "status", "permissions"]);
    expect(fields.filter((f) => !f.optional && !(f.name in me) || !f.optional && me[f.name] === null).map((f) => f.name)).toEqual([]);
  });

  it("parses Swift structs (stored properties only)", () => {
    expect(swiftFields(SOURCES, "AgentCheck")).toEqual([{ name: "verdict", optional: false }, { name: "by", optional: false }, { name: "findings", optional: false }, { name: "note", optional: true }]);
    expect(swiftFields(SOURCES, "AgentTask").map((f) => f.name)).toEqual(expect.arrayContaining(["question", "plan", "stopRequested", "parentId", "resources"]));
    expect(swiftFields(SOURCES, "AgentTask").map((f) => f.name)).not.toContain("statusLabel");
  });

  it("a waiting task, its question, plan and progress", () => {
    const task = wire(waiting);
    expect(task.status).toBe("waiting");
    for (const [struct, json] of [["AgentTask", task], ["AgentQuestion", task.question], ["AgentPlan", task.plan], ["AgentPlan.Step", (task.plan as any).steps[0]], ["AgentTaskProgress", task.progress]] as const) {
      expect(conforms(struct.split(".").at(-1)!, json as Record<string, unknown>)).toEqual({ struct: struct.split(".").at(-1), missing: [], nulls: [] });
    }
    expect(conforms("Counts", (task.progress as any).counts)).toMatchObject({ missing: [] });
  });

  it("the inbox, hand-offs, memory and schedules", () => {
    expect(conforms("AgentInbox", box)).toEqual({ struct: "AgentInbox", missing: [], nulls: [] });
    expect(conforms("HandOffs", box.handOffs)).toEqual({ struct: "HandOffs", missing: [], nulls: [] });
    expect(box.handOffs.toMe).toHaveLength(1);
    expect(conforms("HandOff", box.handOffs.toMe[0])).toMatchObject({ missing: [] });
    expect(box.memory.length).toBeGreaterThanOrEqual(2);
    for (const m of box.memory) expect(conforms("MemoryItem", m)).toMatchObject({ missing: [], nulls: [] });
    expect(conforms("AgentSchedule", schedule)).toEqual({ struct: "AgentSchedule", missing: [], nulls: [] });
  });

  it("notifications for the person who must act", () => {
    expect(conforms("AgentNotifications", noteList)).toEqual({ struct: "AgentNotifications", missing: [], nulls: [] });
    expect((noteList.items as any[]).length).toBeGreaterThanOrEqual(1);
    for (const n of noteList.items as any[]) expect(conforms("AgentNotification", n)).toEqual({ struct: "AgentNotification", missing: [], nulls: [] });
  });

  it("the task's shared thread", () => {
    expect(conforms("TaskThreadView", threadView)).toEqual({ struct: "TaskThreadView", missing: [], nulls: [] });
    expect((threadView.messages as any[]).length).toBeGreaterThanOrEqual(1);
    for (const m of threadView.messages as any[]) expect(conforms("TaskThreadMessage", m)).toEqual({ struct: "TaskThreadMessage", missing: [], nulls: [] });
    expect(conforms("TaskThreadPosted", { message: null, answered: true })).toEqual({ struct: "TaskThreadPosted", missing: [], nulls: [] });
  });

  it("capability install requests", async () => {
    const { Capabilities } = await import("../apps/core/src/agent/capabilities.ts");
    const { skills } = await import("../apps/core/src/skills/catalogue.ts");
    const sk = skills.find((s) => s.status === "imported")!;
    const r = wire(await new Capabilities(cell).request(T, B, CONTROLLER, { kind: "skill", id: sk.id }, { need: "a method" }, null));
    expect(conforms("CapabilityInstall", r)).toEqual({ struct: "CapabilityInstall", missing: [], nulls: [] });
  });

  it("the check result a finished task carries", () => {
    expect(conforms("AgentCheck", { verdict: "pass", by: "rules", findings: [] })).toMatchObject({ missing: [] });
  });
});
