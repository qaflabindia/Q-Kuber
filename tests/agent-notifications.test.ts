/**
 * Phase 5 (AGT-28): notifications. Events become sealed inbox notifications for the people who must
 * act (a task's owner, the role a hand-off went to, approvers under the second-person rule), once per
 * person and subject, and are forwarded to the workspace webhook with the kind of work only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { createHmac } from "node:crypto";
import { randomUUID } from "node:crypto";
import type { Cell, CopilotReply } from "@kuber/core";
import { Orchestrator, type Task } from "../apps/core/src/orchestrator/index.ts";
import { Notifications } from "../apps/core/src/agent/notifications.ts";
import { Collaboration } from "../apps/core/src/agent/collab.ts";
import { startCell, enrol } from "./helpers.ts";

const T = "agentnote", B = "main", SU = "superuser:ravi", ADMIN = "admin:ali", CTRL = "controller:asha", CTRL2 = "controller:bina", STAFF = "staff:pia", TREAS = "treasurer:meena";
const clock = { value: "2026-11-05" };
let cell: Cell, stop: () => Promise<void>, db: ReturnType<typeof postgres>;
const sent: { url: string; body: string; signature: string }[] = [];
let notes: Notifications;
const replies: Record<string, CopilotReply> = {};

const reply = (over: Partial<CopilotReply>): CopilotReply => ({ reply: "done", cards: [], engine: "fake", trace: [], answeredFrom: [], outcome: "answered", turnId: randomUUID(), completion: "complete", ...over } as CopilotReply);
let o: Orchestrator;
const settle = async (who: string, id: string, done: (t: Task) => boolean) => {
  for (let i = 0; i < 400; i++) { const t = await o.get(T, who, B, id); if (done(t)) return t; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error("task did not settle");
};

beforeAll(async () => {
  const started = await startCell(clock);
  ({ cell, stop } = started);
  db = postgres(started.db.ownerUrl, { max: 1, onnotice: () => undefined });
  await enrol(cell, T, [SU, ADMIN, CTRL, CTRL2, STAFF, TREAS]);
  await cell.gl.openBook(T, B, T, "company", SU);
  notes = new Notifications(cell, async (url, body, signature) => { sent.push({ url, body, signature }); });
  // History before notifications start: never notified.
  await new Collaboration(cell).handOff(T, B, STAFF, { toRole: "treasurer", title: "Old hand-off", detail: "before notifications existed" });
  await notes.pump();
  o = new Orchestrator(cell, async (task) => replies[task.input.goal]!, 2);
  await o.start();
}, 120_000);
afterAll(async () => { o?.stop(); await db?.end(); await stop?.(); });

describe("notifications", () => {
  it("starts from now: history before the first run is not notified", async () => {
    expect(await notes.pump()).toBe(0);
    expect((await notes.list(T, B, TREAS)).items).toEqual([]);
  });

  it("a task that asks its owner, and one whose plans wait for another approver, reach the right people once", async () => {
    await notes.setWebhook(T, ADMIN, "https://hooks.example.org/kuber/abc123");
    const ask = "Prepare the vendor follow-ups for this month";
    replies[ask] = reply({ reply: "Which language?", waitingFor: { question: "English or Tamil?" }, checkpoint: { version: 1, mode: "finance", steps: [], question: { question: "English or Tamil?" }, bookVersion: 0, mandateHash: "x" } as never });
    const t1 = await o.create(T, CTRL, B, { requestId: randomUUID(), goal: ask, project: "ar", mode: "finance", start: true });
    await settle(CTRL, t1.id, (t) => t.status === "waiting");
    const plans = "Record the October rent bill";
    replies[plans] = reply({ reply: "Prepared.", cards: [{ kind: "write", status: "proposed", planId: randomUUID(), title: "Record rent" } as never] });
    const t2 = await o.create(T, STAFF, B, { requestId: randomUUID(), goal: plans, project: "ap", mode: "finance", start: true });
    await settle(STAFF, t2.id, (t) => t.status === "blocked");

    expect(await notes.pump()).toBeGreaterThanOrEqual(4);
    expect(await notes.pump()).toBe(0);                                         // nothing twice
    const ctrl = await notes.list(T, B, CTRL);
    expect(ctrl.items.map((n) => [n.kind, n.title])).toEqual(expect.arrayContaining([["task_waiting", "Q-Kuber asks: English or Tamil?"], ["plans_for_you", "Plans Q-Kuber prepared for pia wait for another approver"]]));
    expect(ctrl.unread).toBe(ctrl.items.length);
    const staff = await notes.list(T, B, STAFF);
    expect(staff.items.map((n) => [n.kind, n.title, n.href])).toEqual([["task_blocked", "1 plan from your task wait for approval", `/orchestrator#task-${t2.id}`]]);
    // Approvers other than the owner are told; the owner and people who cannot approve are not told twice or at all.
    expect((await notes.list(T, B, SU)).items.map((n) => n.kind)).toEqual(["plans_for_you"]);
    expect((await notes.list(T, B, CTRL2)).items.map((n) => n.kind)).toEqual(["plans_for_you"]);
    expect((await notes.list(T, B, ADMIN)).items).toEqual([]);
    // Sealed at rest; forwarded with the kind of work only, signed.
    const [raw] = await db`SELECT body FROM agent.notifications WHERE tenant_id=${T} AND principal=${CTRL} AND kind='task_waiting'`;
    expect(String(raw!.body)).not.toMatch(/Tamil/);
    expect(sent.length).toBeGreaterThanOrEqual(4);
    for (const s of sent) {
      expect(s.url).toBe("https://hooks.example.org/kuber/abc123");
      expect(s.body).not.toMatch(/Tamil|rent|vendor/i);
      expect(s.signature).toBe(createHmac("sha256", notes.signingKey(T)).update(s.body).digest("hex"));
    }
    expect(JSON.parse(sent.find((s) => JSON.parse(s.body).kind === "task_waiting")!.body)).toMatchObject({ to: CTRL, text: "A Q-Kuber task is waiting for your answer", link: `/orchestrator#task-${t1.id}` });
  });

  it("a hand-off reaches its role, and the sender hears when it is closed", async () => {
    const collab = new Collaboration(cell);
    const h = await collab.handOff(T, B, STAFF, { toRole: "controller", title: "Check the October accruals", detail: "Two invoices look duplicated." });
    await notes.pump();
    expect((await notes.list(T, B, CTRL)).items.filter((n) => n.kind === "handoff").map((n) => n.title)).toEqual(["Handed to controller: Check the October accruals"]);
    expect((await notes.list(T, B, CTRL2)).items.some((n) => n.kind === "handoff")).toBe(true);
    expect((await notes.list(T, B, TREAS)).items.some((n) => n.kind === "handoff")).toBe(false);
    await collab.decideHandOff(T, B, CTRL, h.id, "done", "Fixed.");
    await notes.pump();
    expect((await notes.list(T, B, STAFF)).items.find((n) => n.kind === "handoff_closed")).toMatchObject({ title: "Done: Check the October accruals", detail: "By asha" });
  });

  it("a handler that fails once is retried: the recipient's inbox is filled on the next pump", async () => {
    let failures = 1;
    const flaky = new (class extends Notifications {
      protected override async handle(tenant: string, type: string, d: Record<string, unknown>, by: string) {
        if (type === "AgentHandOffChanged" && failures > 0) { failures--; throw new Error("transient: identity lookup timed out"); }
        return super.handle(tenant, type, d, by);
      }
    })(cell, async () => undefined);
    const gst = async () => (await notes.list(T, B, TREAS)).items.filter((n) => n.title === "Handed to treasurer: Approve the GST payment");
    await new Collaboration(cell).handOff(T, B, CTRL, { toRole: "treasurer", title: "Approve the GST payment", detail: "Due Friday." });
    expect(await flaky.pump()).toBe(0);                                         // the handler failed
    expect(await gst()).toEqual([]);
    expect(await flaky.pump()).toBe(1);                                         // retried, not skipped
    expect(await gst()).toHaveLength(1);
    expect(await flaky.pump()).toBe(0);                                         // and not twice
  });

  it("an event that commits after a later-issued one is still delivered, and the cursor waits for it", async () => {
    const collab = new Collaboration(cell);
    type Env = { type: string; globalPosition: string };
    const store = cell.store as unknown as { append: (...a: unknown[]) => Promise<Env[]> };
    const original = store.append;
    let release!: () => void, held!: (pos: string) => void;
    const gate = new Promise<void>((r) => { release = r; }), heldAt = new Promise<string>((r) => { held = r; });
    // Hold the first hand-off's transaction open after its event is written (position drawn, not committed).
    store.append = async function (this: unknown, ...a: unknown[]) {
      const out = await original.apply(this, a);
      if (out[0]?.type === "AgentHandOffChanged") { store.append = original; held(out[0].globalPosition); await gate; }
      return out;
    };
    const quick = new Notifications(cell, async () => undefined, { settleMs: 0 });
    const titles = async () => (await notes.list(T, B, TREAS)).items.map((n) => n.title);
    const cursor = async () => BigInt((await db`SELECT position::text AS p FROM agent.notification_cursor WHERE id=1`)[0]!.p as string);
    try {
      const early = collab.handOff(T, B, CTRL, { toRole: "treasurer", title: "Issued first", detail: "commits last" });
      const earlyPos = BigInt(await heldAt);
      await collab.handOff(T, B, CTRL, { toRole: "treasurer", title: "Issued second", detail: "commits first" });
      for (let i = 0; i < 4; i++) await quick.pump();                           // every checkpoint stage runs
      expect(await titles()).toContain("Handed to treasurer: Issued second");
      expect(await titles()).not.toContain("Handed to treasurer: Issued first");
      expect(await cursor()).toBeLessThan(earlyPos);                            // the open transaction fences the cursor
      release(); await early;
      await quick.pump();
      expect(await titles()).toContain("Handed to treasurer: Issued first");   // not skipped
      for (let i = 0; i < 40 && (await cursor()) < earlyPos; i++) { await quick.pump(); await new Promise((r) => setTimeout(r, 50)); }
      expect(await cursor()).toBeGreaterThanOrEqual(earlyPos);                 // and the cursor moves on once it is delivered
      expect(await quick.pump()).toBe(0);
    } finally { store.append = original; release(); }
  });

  it("people mark their notifications read; the webhook needs https and is shown masked", async () => {
    const before = await notes.list(T, B, CTRL);
    expect(await notes.markRead(T, B, CTRL, before.items[0]!.id)).toBe(1);
    expect((await notes.list(T, B, CTRL)).unread).toBe(before.unread - 1);
    expect(await notes.markRead(T, B, CTRL, "all")).toBe(before.unread - 1);
    expect((await notes.list(T, B, CTRL, { unread: true })).items).toEqual([]);
    await expect(notes.setWebhook(T, ADMIN, "http://hooks.example.org/x")).rejects.toThrow(/https/);
    await expect(notes.setWebhook(T, STAFF, "https://hooks.example.org/x")).rejects.toThrow();
    expect(await notes.settings(T, ADMIN)).toEqual({ webhook: "https://hooks.example.org/…", signingKey: notes.signingKey(T) });
    expect(await notes.setWebhook(T, ADMIN, null)).toEqual({ webhook: null });
  });
});
