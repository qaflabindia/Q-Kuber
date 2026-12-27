/**
 * Zero Trust Execution is a flagging layer by default: it judges every action and records the decision and any breach,
 * alerts the person and asks for approval of R4 actions, but it never stops the action.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { startCell, enrol } from "./helpers.ts";
import type { Cell } from "@kuber/core";
import { ZteGuard, type ZteProposal } from "../apps/core/src/zte/guard.ts";
import { Notifications } from "../apps/core/src/agent/notifications.ts";
import { agentTurnStream } from "@kuber/contracts/zte";

const tenant = "zte-flag-fixture", book = "main", owner = "owner:fixture";
let cell: Cell, stop: () => Promise<void>, guard: ZteGuard;

beforeAll(async () => {
  vi.stubEnv("KUBER_ZTE_TENANTS", tenant);
  ({ cell, stop } = await startCell({ value: "2026-04-15" }));
  await enrol(cell, tenant, [owner]);
  await cell.gl.openBook(tenant, book, tenant, "freelancer", owner);
  await cell.settle();
  guard = new ZteGuard(cell);
}, 120_000);
afterAll(async () => { vi.unstubAllEnvs(); await stop?.(); });

const read = { reversibility: "none" as const, dataClasses: ["financial"], permission: "read" };
const proposal = (over: Partial<ZteProposal> = {}): ZteProposal => ({ channel: "copilot", tenant, book, agent: "agent:copilot", onBehalfOf: owner,
  turnId: randomUUID(), tool: "kuber_accounts", args: {}, entry: read, scope: { ok: true }, ctx: { ok: true }, ...over });
const chain = async (turnId: string) => (await cell.store.readStream(tenant, agentTurnStream(tenant, turnId))).map((e) => ({ type: e.type, data: e.data as Record<string, unknown> }));

it("does not enforce unless asked to", () => {
  expect(guard.enforcing).toBe(false);
  expect(new ZteGuard(cell, undefined, { enforce: true }).enforcing).toBe(true);
});

it("flags a breach without stopping the action, and records what it would have done", async () => {
  const p = proposal({ args: { bookId: "someone-elses" } });
  const v = await guard.decide(p);
  expect(v).toMatchObject({ decision: "deny", reason: "identity_mismatch", breach: true, stopped: false, message: "" });
  const [d, flag] = await chain(p.turnId);
  expect(d).toMatchObject({ type: "ZteDecisionRecorded", data: { decision: "deny", enforced: false } });
  expect(String(d!.data.detail)).toMatch(/flagged, not stopped/);
  expect(flag).toMatchObject({ type: "ZteBreachFlagged", data: { check: "auth", reason: "identity_mismatch", stopped: "flagged" } });
});

it("lets an untrusted-context, unregistered or switched-off call through the guard, flagged", async () => {
  expect(await guard.decide(proposal({ ctx: { ok: false, detail: "instruction-like text" } }))).toMatchObject({ reason: "untrusted_context", breach: true, stopped: false });
  expect(await guard.decide(proposal({ entry: null, scope: { ok: false, reason: "not_registered", detail: "x", breach: true } }))).toMatchObject({ stopped: false, breach: true });
  expect(await guard.decide(proposal({ scope: { ok: false, reason: "switched_off", detail: "x", breach: false } }))).toMatchObject({ stopped: false, breach: false });
});

it("asks for a person's approval of an R4 action but does not hold it", async () => {
  const p = proposal({ tool: "kuber_release_payment", args: { paymentId: "PAY-1" }, entry: { reversibility: "irreversible", dataClasses: ["financial"], permission: "journal.post" } });
  const v = await guard.decide(p);
  expect(v).toMatchObject({ decision: "escalate", reason: "needs_person", risk: "R4", stopped: false, message: "" });
  expect((await chain(p.turnId))[0]).toMatchObject({ data: { decision: "escalate", enforced: false } });
});

it("an action whose decision cannot be recorded still runs, and the failure is logged", async () => {
  const spy = vi.spyOn(cell.store, "tenantTx").mockRejectedValueOnce(new Error("database is read-only"));
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    expect(await guard.decide(proposal())).toMatchObject({ reason: "evidence_unavailable", breach: true, stopped: false });
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/flagged, not stopped/));
  } finally { spy.mockRestore(); log.mockRestore(); }
});

it("enforcing mode still stops the action", async () => {
  const hard = new ZteGuard(cell, undefined, { enforce: true });
  expect(await hard.decide(proposal({ args: { bookId: "someone-elses" } }))).toMatchObject({ decision: "deny", stopped: true });
});

it("tells the person it was flagged, not stopped", async () => {
  const notes = new Notifications(cell, async () => undefined);
  await notes.pump();
  const p = proposal({ args: { tenant: "another-workspace" } });
  await guard.decide(p);
  await notes.pump();
  const items = (await notes.list(tenant, book, owner)).items.filter((n) => n.kind === "zte_alert");
  expect(items).toContainEqual(expect.objectContaining({ title: expect.stringMatching(/ZTE flagged kuber_accounts: possible breach/) }));
});
