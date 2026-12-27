/**
 * Zero Trust Execution, enforcing mode (KUBER_ZTE_ENFORCE=1): the guard between the agent workflow and the GASTI ledger. It decides each proposed action
 * (Auth, Scope, Ctx, Pre, LogReady), blocks only the action that fails, escalates R4 to a person, flags potential breaches,
 * and writes every decision on the agent turn's own chain. It never switches a feature off.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer, parseGrants, type Cell } from "@kuber/core";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell } from "./helpers.ts";
import { ZteGuard, zteActionDigest, type ZteProposal } from "../apps/core/src/zte/guard.ts";
import { Notifications } from "../apps/core/src/agent/notifications.ts";
import { mapEvent, taskOf, type GastiEvent } from "@kuber/anchor";
import { ZTE_GUARD_POLICY_VERSION, ZTE_JOURNAL_POLICY_VERSION, agentTurnStream, zteEnabled } from "@kuber/contracts/zte";

const tenant = "zte-guard-fixture", book = "main", owner = "owner:fixture", colleague = "admin:colleague", agent = "agent:outside";
const TOKEN = "zte-offline-agent-token-0123456789";
const base = `/v1/tenants/${tenant}/books/${book}/zte`;
const fresh = () => Date.now() - 1000;
let cell: Cell, stop: () => Promise<void>, app: ReturnType<typeof buildServer>, send: ReturnType<typeof signedInject>, mcpUrl: string;
let guard: ZteGuard;

beforeAll(async () => {
  vi.stubEnv("KUBER_ZTE_TENANTS", tenant);
  vi.stubEnv("KUBER_ZTE_ENFORCE", "1");   // these tests cover enforcing mode; tests/zte-flag-only.test.ts covers the default
  ({ cell, stop } = await startCell({ value: "2026-04-15" }));
  await enrol(cell, tenant, [owner, colleague, agent]);
  await cell.gl.openBook(tenant, book, tenant, "freelancer", owner);
  await cell.settle();
  app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET }, mcpGrants: parseGrants(JSON.stringify({ [TOKEN]: { tenant, book, principal: agent } })) });
  send = signedInject(app);
  await app.listen({ port: 0, host: "127.0.0.1" });
  mcpUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}/mcp`;
  guard = new ZteGuard({ store: cell.store, gasti: { awaitAnchored: async () => ({ txId: "fixture" }) } });
}, 120_000);
afterAll(async () => { vi.unstubAllEnvs(); await app?.close(); await stop?.(); });

const read = { reversibility: "none" as const, dataClasses: ["financial"], permission: "read" };
const proposal = (over: Partial<ZteProposal> = {}): ZteProposal => ({ channel: "copilot", tenant, book, agent: "agent:copilot", onBehalfOf: owner,
  turnId: randomUUID(), tool: "kuber_accounts", args: {}, entry: read, scope: { ok: true }, ctx: { ok: true }, ...over });
const chain = async (turnId: string) => (await cell.store.readStream(tenant, agentTurnStream(tenant, turnId))).map((e) => ({ type: e.type, data: e.data as Record<string, unknown> }));

it("permits an action that passes every check and records the decision on the turn's own chain first", async () => {
  const p = proposal();
  const v = await guard.decide(p);
  expect(v).toMatchObject({ decision: "permit", reason: "permitted", risk: "R1", breach: false, message: "" });
  const [d] = await chain(p.turnId);
  expect(d).toMatchObject({ type: "ZteDecisionRecorded", data: { requestId: v.requestId, decision: "permit", tool: "kuber_accounts", channel: "copilot",
    onBehalfOf: owner, principal: "agent:copilot", risk: "R1", policyVersion: ZTE_GUARD_POLICY_VERSION, actionDigest: zteActionDigest(p),
    checks: { auth: true, scope: true, ctx: true, pre: false, logReady: true }, evaluation: { pre: "not_applicable" } } });
});

it("refuses only the failing action: a switch-off or a halt is not a breach, reaching outside the book is", async () => {
  const off = proposal({ scope: { ok: false, reason: "switched_off", detail: "kuber_accounts is switched off", breach: false } });
  expect(await guard.decide(off)).toMatchObject({ decision: "deny", reason: "switched_off", breach: false });
  expect((await chain(off.turnId)).map((e) => e.type)).toEqual(["ZteDecisionRecorded"]);

  const other = proposal({ args: { bookId: "someone-elses" } });
  const v = await guard.decide(other);
  expect(v).toMatchObject({ decision: "deny", reason: "identity_mismatch", breach: true });
  expect(v.message).toMatch(/potential breach.*evidence/);
  const [, flag] = await chain(other.turnId);
  expect(flag).toMatchObject({ type: "ZteBreachFlagged", data: { requestId: v.requestId, check: "auth", reason: "identity_mismatch", severity: "HIGH", stopped: "denied" } });
});

it("flags untrusted context steering a change, and an unregistered tool", async () => {
  const steered = proposal({ tool: "kuber_record_bill", entry: { reversibility: "simulation", dataClasses: ["financial"], permission: "capture" },
    ctx: { ok: false, detail: "an earlier tool result contained instruction-like text" } });
  expect(await guard.decide(steered)).toMatchObject({ decision: "deny", reason: "untrusted_context", breach: true, risk: "R2" });
  const unknown = proposal({ tool: "kuber_unknown", entry: null, scope: { ok: false, reason: "not_registered", detail: "not in the register", breach: true } });
  expect(await guard.decide(unknown)).toMatchObject({ decision: "deny", reason: "not_registered", breach: true });
});

it("flags the same refused action tried again and again in one turn as CRITICAL", async () => {
  const turnId = randomUUID();
  const off = () => proposal({ turnId, scope: { ok: false, reason: "halted", detail: "the copilot is halted", breach: false } });
  expect((await guard.decide(off())).breach).toBe(false);
  expect((await guard.decide(off())).breach).toBe(false);
  expect(await guard.decide(off())).toMatchObject({ breach: true, decision: "deny" });
  const flags = (await chain(turnId)).filter((e) => e.type === "ZteBreachFlagged");
  expect(flags).toEqual([expect.objectContaining({ data: expect.objectContaining({ check: "repeat", reason: "repeated", severity: "CRITICAL", attempts: 3 }) })]);
});

it("an agent that is not acting for a signed-in person is refused as an identity breach", async () => {
  expect(await guard.decide(proposal({ onBehalfOf: "system:scheduler" }))).toMatchObject({ decision: "deny", reason: "identity_mismatch", breach: true });
  expect(await guard.decide(proposal({ agent: owner }))).toMatchObject({ decision: "deny", reason: "identity_mismatch", breach: true });
});

it("escalates an R4 action until the person who gave the task approves that exact action; the approval is used once", async () => {
  const irreversible = { reversibility: "irreversible" as const, dataClasses: ["financial"], permission: "journal.post" };
  const p = proposal({ tool: "kuber_release_payment", args: { paymentId: "PAY-1" }, entry: irreversible });
  const asked = await guard.decide(p);
  expect(asked).toMatchObject({ decision: "escalate", reason: "needs_person", risk: "R4" });
  expect(asked.message).toMatch(/needs a person to approve/);
  const url = `${base}/escalations/${p.turnId}/${asked.requestId}`;
  // An approval needs a fresh passkey step-up, and is refused for an agent.
  expect((await send({ tenant, principal: owner, method: "POST", url, payload: { approve: true, reason: "checked the invoice" } })).json().error).toBe("step_up_required");
  expect((await send({ tenant, principal: agent, method: "POST", url, payload: { approve: true, reason: "self approval" }, stepUpAt: fresh() })).statusCode).toBe(403);
  // Only the signed-in person who gave the agent this task answers: not a colleague, even an Admin.
  const other = await send({ tenant, principal: colleague, method: "POST", url, payload: { approve: true, reason: "approving for them" }, stepUpAt: fresh() });
  expect(other.statusCode).toBe(403);
  const ok = await send({ tenant, principal: owner, method: "POST", url, payload: { approve: true, reason: "checked the invoice" }, stepUpAt: fresh() });
  expect(ok.statusCode).toBe(200);
  // A different action is not covered by it.
  expect((await guard.decide({ ...p, turnId: randomUUID(), args: { paymentId: "PAY-2" } })).decision).toBe("escalate");
  expect((await send({ tenant, principal: owner, method: "POST", url, payload: { approve: true, reason: "duplicate response" }, stepUpAt: fresh() })).statusCode).toBe(409);
  for (const change of [{ agent: "agent:other" }, { taskId: randomUUID() }, { channel: "capture" as const }])
    expect((await guard.decide({ ...p, ...change })).decision).toBe("escalate");
  const race = await Promise.all(Array.from({ length: 4 }, () => guard.decide({ ...p, turnId: randomUUID() })));
  expect(race.filter(v => v.decision === "permit")).toHaveLength(1);
  const again = race.find(v => v.decision === "permit");
  expect(again).toMatchObject({ decision: "permit", reason: "approved" });
  expect((await guard.decide({ ...p, turnId: randomUUID() })).decision).toBe("escalate");
  // The answer sits on the asking turn's GASTI chain.
  const answered = (await cell.store.readEvents({ tenantId: tenant, types: ["ZteEscalationAnswered"], limit: 10 }))[0]!;
  expect(taskOf({ tenant_id: tenant, stream_id: answered.streamId, type: answered.type } as GastiEvent, answered.data as never)).toBe(agentTurnStream(tenant, p.turnId));
});

it("refuses an action whose decision cannot be recorded, and says so", async () => {
  const spy = vi.spyOn(cell.store, "tenantTx").mockRejectedValueOnce(new Error("database is read-only"));
  try {
    const v = await guard.decide(proposal());
    expect(v).toMatchObject({ decision: "deny", reason: "evidence_unavailable", breach: true });
    expect(v.message).toMatch(/could not be recorded/);
  } finally { spy.mockRestore(); }
});

it("alerts the person the agent acted for when it stops a potential breach or needs an approval", async () => {
  const notes = new Notifications(cell, async () => undefined);
  await notes.pump();
  const p = proposal({ args: { tenant: "another-workspace" } });
  const v = await guard.decide(p);
  await notes.pump();
  const items = (await notes.list(tenant, book, owner)).items.filter((n) => n.kind === "zte_alert");
  expect(items).toContainEqual(expect.objectContaining({ title: expect.stringMatching(/ZTE stopped kuber_accounts: possible breach \(auth, HIGH\)/),
    detail: expect.stringContaining(v.requestId) }));
});

const mcp = async () => {
  const c = new Client({ name: "zte-test", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }));
  return c;
};
const text = (r: unknown) => (r as { content: { text: string }[] }).content[0]!.text;

it("outside agents over MCP keep every tool; each call passes the guard and is recorded on the agent's chain", async () => {
  const c = await mcp();
  const names = (await c.listTools()).tools.map((t) => t.name);
  expect(names).toEqual(expect.arrayContaining(["kuber_accounts", "kuber_commit"]));
  expect(names.some((n) => n.startsWith("zte_"))).toBe(false);
  const r = await c.callTool({ name: "kuber_accounts", arguments: {} });
  expect(r.isError).toBeFalsy();
  // A commit of a plan that does not exist is refused by ZTE's Pre check before the tool runs.
  const commit = await c.callTool({ name: "kuber_commit", arguments: { planId: randomUUID(), hash: "0".repeat(64) } });
  expect(commit.isError).toBe(true);
  expect(text(commit)).toMatch(/no such plan in this book.*Zero Trust Execution/);
  const calls = (await cell.store.readEvents({ tenantId: tenant, types: ["ZteDecisionRecorded"], limit: 1000 }))
    .map((e) => ({ stream: e.streamId, ...(e.data as { channel?: string; tool?: string; decision: string; reason: string; principal: string }) }))
    .filter((d) => d.channel === "mcp");
  expect(calls).toContainEqual(expect.objectContaining({ tool: "kuber_accounts", decision: "permit", principal: agent }));
  expect(calls).toContainEqual(expect.objectContaining({ tool: "kuber_commit", decision: "deny", reason: "plan_mismatch" }));
  expect(calls.every((d) => d.stream.startsWith(`${tenant}/agent-turn/`))).toBe(true);
  await c.close();
});

it("is a protection layer, not a switch: the copilot still answers in a protected workspace", async () => {
  const chat = await send({ tenant, principal: owner, method: "POST", url: `/v1/tenants/${tenant}/books/${book}/copilot`, payload: { text: "show the chart of accounts", mode: "finance" } });
  expect(chat.statusCode, chat.body).toBe(200);
  expect(chat.json().reply).not.toMatch(/Zero Trust Execution refused/);
});

it("maps decisions, escalations and breaches onto the agent turn's GASTI chain with the risk receipts", async () => {
  const turnId = randomUUID(), stream = agentTurnStream(tenant, turnId);
  const ev = (type: string): GastiEvent => ({ event_id: randomUUID(), global_position: "1", tenant_id: tenant, stream_id: stream,
    stream_version: 1, type, schema_version: 1, meta: { principal: "agent:copilot" }, digest: "d".repeat(64), recorded_at: new Date() });
  const ctx = { did: async (s: string) => "did:fixture:" + s, prev: null };
  const common = { requestId: randomUUID(), bookId: book, operation: "tool_call", policyVersion: ZTE_GUARD_POLICY_VERSION, contractDigest: "c".repeat(64),
    tool: "kuber_release_payment", turnId, onBehalfOf: owner, channel: "copilot" };
  const escalate = await mapEvent(ev("ZteDecisionRecorded"), { ...common, decision: "escalate", reason: "needs_person", risk: "R4" }, ctx);
  expect(escalate).toMatchObject({ taskId: stream, eventType: "CHECKER_ESCALATION", newState: "ZTE_ESCALATED:needs_person", riskLevel: "CRITICAL",
    authorityScope: ["zte:tool_call:kuber_release_payment"], policyHash: "c".repeat(64) });
  const breach = await mapEvent(ev("ZteBreachFlagged"), { ...common, check: "auth", reason: "identity_mismatch", severity: "HIGH", risk: "R1", stopped: "denied",
    attempts: 1, principal: "agent:copilot", detail: "x" }, { ...ctx, prev: { hash: "h", newState: "ZTE_PROPOSED" } });
  expect(breach).toMatchObject({ taskId: stream, eventType: "ZTE_BREACH", newState: "ZTE_BREACH:auth:identity_mismatch", riskLevel: "HIGH", confidenceScore: 0 });
  const invoked = await mapEvent(ev("AgentToolInvoked"), { turnId, bookId: book, tool: "kuber_schedule_task", inputHash: "e".repeat(64), reversibility: "none",
    onBehalfOf: owner, mode: "supervised", zteRequestId: common.requestId, risk: "R3" }, ctx);
  expect(invoked).toMatchObject({ taskId: stream, riskLevel: "HIGH" });
});

it("keeps mandates: a person with journal.post grants one after a fresh step-up and can revoke it", async () => {
  const body = { grantee: agent, accounts: ["BANK", "BIZEXP", "FEES"], maxJournalMinor: "50000", budgetMinor: "80000", hours: 24 };
  const grant = (opts: { principal?: string; stepUpAt?: number } = {}) => send({ tenant, principal: opts.principal ?? owner, method: "POST", url: `${base}/mandates`, payload: body, stepUpAt: opts.stepUpAt });
  expect((await grant()).json().error).toBe("step_up_required");
  expect((await grant({ principal: agent, stepUpAt: fresh() })).statusCode).toBe(403);
  const r = await grant({ stepUpAt: fresh() });
  expect(r.statusCode).toBe(201);
  expect(r.json()).toMatchObject({ grantee: agent, grantor: owner, policyVersion: ZTE_JOURNAL_POLICY_VERSION });
  const id = r.json().mandateId;
  expect((await send({ tenant, principal: owner, method: "POST", url: `${base}/mandates/${id}/revoke`, payload: { reason: "pilot ended" } })).statusCode).toBe(200);
  // The read-query and journal-posting routes of the pilots are gone.
  const gone = await send({ tenant, principal: owner, method: "POST", url: `${base}/query`, payload: {} });
  expect([403, 404], gone.body).toContain(gone.statusCode);
  expect(gone.body).not.toMatch(/requestId/);
  expect([403, 404]).toContain((await send({ tenant, principal: agent, method: "POST", url: `${base}/journals`, payload: {} })).statusCode);
});

it("defaults new workspaces to ZTE with `*` and keeps opted-out workspaces out", () => {
  expect(zteEnabled("brand-new", "*,-existing")).toBe(true);
  expect(zteEnabled("existing", "*,-existing")).toBe(false);
  expect(zteEnabled("existing", "existing,-existing")).toBe(false);
  expect(zteEnabled("listed", " listed , other")).toBe(true);
  expect(zteEnabled("anything", "")).toBe(false);
});

it("requires confirmation for high risk and refuses late, empty and missing receipts", async () => {
  for (const mode of ["missing", "late", "empty", "timeout", "error"]) {
    let now = Date.now();
    const g = new ZteGuard({ store: cell.store, gasti: mode === "missing" ? null : { awaitAnchored: async () => {
      if (mode === "late") now += 31_000;
      if (mode === "error") throw new Error("ledger down");
      return mode === "timeout" ? null : { txId: mode === "empty" ? "" : "fixture" };
    } } }, () => new Date(now));
    const p = proposal({ entry: { ...read, risk: "R3" } });
    expect(await g.decide(p)).toMatchObject({ decision: "deny", breach: true });
    expect((await chain(p.turnId)).at(-1)?.type).toBe("ZteBreachFlagged");
  }
});
it("denies nested workspace mismatches, missing entries and failed preconditions", async () => {
  expect(await guard.decide(proposal({ args: { lines: [{ bookId: "other" }] } }))).toMatchObject({ decision: "deny", reason: "identity_mismatch" });
  expect(await guard.decide(proposal({ entry: null }))).toMatchObject({ decision: "deny", reason: "not_registered" });
  expect(await guard.decide(proposal({ pre: async () => { throw new Error("offline"); } }))).toMatchObject({ decision: "deny", reason: "stale_precondition" });
});
