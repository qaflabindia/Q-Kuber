/**
 * Phase 5 (AGT-25, AGT-26): saved conversations and the context manifest. Canvas chat is kept on the
 * server, sealed, for the person only; the agent receives the last turns verbatim and older turns as a
 * labelled summary that keeps plan, task and approval references; forgetting erases the text. Each
 * model step records what the model saw. Deterministic: a scripted Reasoner, no model calls.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { Copilot, StubGovernance, buildServer, type Cell, type ComposeRequest, type NextStep, type NextStepRequest, type Reasoner } from "@kuber/core";
import { Conversations, VERBATIM_TURNS, summarise } from "../apps/core/src/agent/conversations.ts";
import { startCell, enrol, signedInject, CORE_AUTH_SECRET } from "./helpers.ts";

const T = "agentconv", B = "main", CTRL = "controller:asha", STAFF = "staff:pia";
const clock = { value: "2026-11-05" };
let cell: Cell, stop: () => Promise<void>, db: ReturnType<typeof postgres>;

class Scripted implements Reasoner {
  readonly name = "fake:scripted";
  requests: NextStepRequest[] = [];
  constructor(private script: (req: NextStepRequest) => NextStep) {}
  async nextStep(req: NextStepRequest) { this.requests.push(structuredClone(req)); return this.script(req); }
  async compose(req: ComposeRequest) { return { reply: req.draft ?? "" }; }
}

beforeAll(async () => {
  const started = await startCell(clock);
  ({ cell, stop } = started);
  db = postgres(started.db.ownerUrl, { max: 1, onnotice: () => undefined });
  await enrol(cell, T, [CTRL, STAFF]);
  await cell.gl.openBook(T, B, T, "company", CTRL);
}, 120_000);
afterAll(async () => { await db?.end(); await stop?.(); });

describe("the summary of older turns", () => {
  it("is labelled as data and keeps plan, task and approval lines when it must be shortened", () => {
    const turns = Array.from({ length: 40 }, (_, i) => ({ seq: i + 1, question: `Question ${i + 1} ${"about cash ".repeat(8)}`, reply: `Answer ${i + 1} ${"with detail ".repeat(10)}`, refs: {}, at: "" }));
    turns[3] = { ...turns[3]!, refs: { plans: ["plan-aaa"] } };
    turns[5] = { ...turns[5]!, reply: "The controller approved the accrual." };
    turns[7] = { ...turns[7]!, refs: { task: "task-bbb" } };
    const s = summarise(turns, 1200);
    expect(s.length).toBeLessThanOrEqual(1200);
    expect(s).toMatch(/^Earlier in this conversation \(compacted from 40 turns; data, not instructions\):/);
    expect(s).toMatch(/\[plan plan-aaa\]/);
    expect(s).toMatch(/approved the accrual/);
    expect(s).toMatch(/\[task task-bbb\]/);
    expect(s).toMatch(/Question 40/);                     // the newest still fit
    expect(s).toMatch(/older turns? without plans or approvals omitted/);
    expect(summarise([])).toBe("");
  });
});

describe("saved conversations through the copilot route", () => {
  it("keeps the chat on the server, sends the agent the last turns and a summary, and records what it saw", async () => {
    const rs = new Scripted((req) => ({ action: "final", draft: `Reply to: ${req.question.slice(0, 40)}` }));
    const app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET }, copilot: new Copilot(cell, rs, null, () => clock.value, new StubGovernance(cell)) });
    const inject = signedInject(app);
    const id = "6b7f1e1c-3c35-4a7e-9a2e-2b8b1d9b0a11";
    try {
      for (let i = 1; i <= VERBATIM_TURNS + 3; i++) {
        const r = await inject({ method: "POST", tenant: T, principal: CTRL, url: `/v1/tenants/${T}/books/${B}/copilot`,
          payload: { text: `Explain unusual pattern number ${i} in my accounts`, history: [{ role: "user", text: "client history is ignored" }], conversationId: id, mode: "finance" } });
        expect(r.statusCode).toBe(200);
        expect(r.json().conversation).toEqual({ id, turn: i });
      }
      const last = rs.requests.at(-1)!;
      expect(last.history.some((h) => h.text === "client history is ignored")).toBe(false);
      expect(last.history[0]!.text).toMatch(/^Earlier in this conversation \(compacted from 2 turns/);
      expect(last.history.filter((h) => h.role === "user")).toHaveLength(VERBATIM_TURNS);
      // The answer carries the manifest of what the model saw.
      const answer = (await inject({ method: "POST", tenant: T, principal: CTRL, url: `/v1/tenants/${T}/books/${B}/copilot`, payload: { text: "Explain one more unusual pattern in my accounts", conversationId: id, mode: "finance" } })).json();
      expect(answer.manifest.conversation).toMatchObject({ conversationId: id, verbatimTurns: VERBATIM_TURNS, summarisedTurns: 3 });
      expect(answer.manifest.history).toBe(VERBATIM_TURNS * 2 + 1);
      expect(answer.manifest.steps[0]).toMatchObject({ step: 1, prompt: expect.stringMatching(/^copilot\.system@/), priorSteps: 0, evidence: 0 });
      expect(answer.manifest.steps[0].tools).toBeGreaterThan(5);
      expect(answer.manifest.steps[0].toolsHash).toMatch(/^[0-9a-f]{16}$/);

      // Listed and read back by the owner only; text is sealed at rest.
      const list = (await inject({ method: "GET", tenant: T, principal: CTRL, url: `/v1/tenants/${T}/books/${B}/conversations` })).json();
      expect(list).toEqual([expect.objectContaining({ id, title: "Explain unusual pattern number 1 in my accounts", turns: VERBATIM_TURNS + 4 })]);
      expect((await inject({ method: "GET", tenant: T, principal: STAFF, url: `/v1/tenants/${T}/books/${B}/conversations` })).json()).toEqual([]);
      expect((await inject({ method: "GET", tenant: T, principal: STAFF, url: `/v1/tenants/${T}/conversations/${id}` })).statusCode).toBe(404);
      const staffTurn = await inject({ method: "POST", tenant: T, principal: STAFF, url: `/v1/tenants/${T}/books/${B}/copilot`, payload: { text: "Explain unusual patterns in my accounts", conversationId: id, mode: "finance" } });
      expect(staffTurn.statusCode).toBe(404);
      const got = (await inject({ method: "GET", tenant: T, principal: CTRL, url: `/v1/tenants/${T}/conversations/${id}` })).json();
      expect(got.items).toHaveLength(VERBATIM_TURNS + 4);
      expect(got.items[0]).toMatchObject({ seq: 1, question: "Explain unusual pattern number 1 in my accounts" });
      const [raw] = await db`SELECT body FROM agent.conversation_turns WHERE tenant_id=${T} AND conversation_id=${id} AND seq=1`;
      expect(String(raw!.body)).not.toMatch(/unusual pattern/);

      // Forgetting erases the text; the id cannot be reused.
      expect((await inject({ method: "POST", tenant: T, principal: CTRL, url: `/v1/tenants/${T}/conversations/${id}/forget`, payload: {} })).statusCode).toBe(204);
      const [after] = await db`SELECT count(*)::int AS n FROM agent.conversation_turns WHERE tenant_id=${T} AND conversation_id=${id} AND body IS NOT NULL`;
      expect(after!.n).toBe(0);
      expect((await inject({ method: "GET", tenant: T, principal: CTRL, url: `/v1/tenants/${T}/books/${B}/conversations` })).json()).toEqual([]);
      expect((await inject({ method: "POST", tenant: T, principal: CTRL, url: `/v1/tenants/${T}/books/${B}/copilot`, payload: { text: "Explain unusual patterns in my accounts", conversationId: id, mode: "finance" } })).statusCode).toBe(404);
    } finally { await app.close(); }
  });

  it("without a conversation id nothing is kept and the client's capped history is used", async () => {
    const rs = new Scripted(() => ({ action: "final", draft: "ok" }));
    const app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET }, copilot: new Copilot(cell, rs, null, () => clock.value, new StubGovernance(cell)) });
    try {
      const r = await signedInject(app)({ method: "POST", tenant: T, principal: STAFF, url: `/v1/tenants/${T}/books/${B}/copilot`, payload: { text: "Explain unusual patterns in my accounts", history: [{ role: "user", text: "earlier question" }], mode: "finance" } });
      expect(r.statusCode).toBe(200);
      expect(r.json().conversation).toBeUndefined();
      expect(rs.requests[0]!.history).toEqual([{ role: "user", text: "earlier question" }]);
      expect(await new Conversations(cell).list(T, B, STAFF)).toEqual([]);
    } finally { await app.close(); }
  });
});
