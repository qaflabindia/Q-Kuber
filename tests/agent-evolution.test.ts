/**
 * AGT-32..AGT-36: the agent learns from its own experience inside the product. Opt-in sealed traces; a
 * corrected tool call, a failure and a person's rating become candidate examples; curators accept them;
 * an optimise run (a fake middleware here) yields a candidate that the promotion gate passes or blocks;
 * a second person approves; the active version travels with each call; rollback restores the previous one.
 * The agent writes skills from its work, reviewed by a second person under the Deny/Approve/Auto gate.
 * Deterministic: a scripted Reasoner and a scripted optimiser, no model or network calls.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { createHash } from "node:crypto";
import { Copilot, StubGovernance, type Cell, type NextStep, type NextStepRequest } from "@kuber/core";
import { Evolution, gate, type JobState, type OptimizePayload, type OptimizeResult } from "../apps/core/src/agent/evolution.ts";
import { WorkspaceSkills } from "../apps/core/src/agent/workspace-skills.ts";
import { ReasonerError } from "../apps/core/src/copilot/reasoner.ts";
import { startCell, enrol } from "./helpers.ts";

const T = "agentlearn", B = "main", SU = "superuser:sue", CTRL = "controller:asha", ADMIN = "admin:ali", OWNER = "system_owner:sam", OWNER2 = "system_owner:sid";
const clock = { value: "2026-11-16" };
let cell: Cell, stop: () => Promise<void>, db: ReturnType<typeof postgres>;

class Scripted {
  readonly name = "fake:scripted";
  requests: NextStepRequest[] = [];
  constructor(private script: (req: NextStepRequest, n: number) => Promise<NextStep> | NextStep) {}
  async nextStep(req: NextStepRequest) {
    if (req.system.id === "copilot.checker") return { action: "final" as const, draft: '{"verdict":"pass","findings":[]}' };
    this.requests.push(structuredClone(req));
    return this.script(req, this.requests.length);
  }
  async compose(r: { draft?: string }) { return { reply: r.draft ?? "" }; }
}
const canonical = (v: unknown): string => JSON.stringify(v, (_k, x) => x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a < b ? -1 : 1)) : x);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** A scripted optimiser: records what it was sent and returns the result the test sets. */
class FakeOptimizer {
  sent: OptimizePayload[] = [];
  state: JobState = { status: "running" };
  async start(_t: string, p: OptimizePayload) { this.sent.push(p); return { job: "a".repeat(32) }; }
  async status() { return this.state; }
}
const result = (over: Partial<OptimizeResult["evaluation"]> = {}, scores = { before: 0.6, after: 0.8 }, content: Record<string, unknown> = { self: { signature: { instructions: "Pick the tool whose schema the request fits; send every required field." }, demos: [] } }): OptimizeResult => ({
  program: "next_step", sha256: sha(canonical(content)), content, optimizer: "gepa", seed: 7, datasetHash: "d".repeat(64), metric: "next_step.tool_args.v1",
  split: { train: 5, holdout: 2, holdoutIds: [] }, scores,
  evaluation: { metric: "next_step.tool_args.v1", examples: 10, incumbent: 0.7, candidate: 0.85, hardFailures: { incumbent: 0, candidate: 0 }, regressions: [], perExample: [], ...over },
});

let ask: (rs: Scripted, text: string, principal?: string) => Promise<{ turnId: string; reply: string }>;
let evo: Evolution, opt: FakeOptimizer;

beforeAll(async () => {
  const started = await startCell(clock);
  ({ cell, stop } = started);
  db = postgres(started.db.ownerUrl, { max: 1, onnotice: () => undefined });
  await enrol(cell, T, [SU, CTRL, ADMIN, OWNER, OWNER2]);
  await cell.gl.openBook(T, B, T, "company", CTRL);
  opt = new FakeOptimizer();
  evo = new Evolution(cell, { optimizerFor: async () => opt, basePath: "/nonexistent" });
  ask = async (rs, text, principal = CTRL) => {
    const copilot = new Copilot(cell, rs as never, null, () => clock.value, new StubGovernance(cell));
    copilot.useExperience(evo);
    const r = await copilot.ask({ tenant: T, book: B, principal }, text, [], { mode: "finance", budget: "task", sessionId: crypto.randomUUID() });
    return { turnId: r.turnId!, reply: r.reply };
  };
}, 120_000);
afterAll(async () => { await db?.end(); await stop?.(); });

const repairing = () => new Scripted((_req, n) => {
  if (n === 1) throw new ReasonerError("rejected", "agent middleware 422 args_invalid: arguments do not match kuber_trial_balance's input schema", { status: 422, code: "args_invalid", body: { tool: "kuber_trial_balance" } });
  if (n === 2) return { action: "tool", tool: "kuber_accounts", args: {} };
  return { action: "final", draft: "Here is the chart of accounts." };
});

describe("capture (AGT-32)", () => {
  it("keeps nothing until the owner opts in", async () => {
    await ask(repairing(), "Show me the chart of accounts");
    expect((await db`SELECT count(*)::int AS n FROM agent.turn_traces WHERE tenant_id=${T}`)[0]!.n).toBe(0);
    await expect(evo.startRun(T, OWNER, { program: "next_step" })).rejects.toThrow(/not allowed its history/);
  });

  it("with the opt-in, a corrected tool call becomes a labelled candidate; the trace is sealed", async () => {
    await cell.identity.setOptimisationOptIn(T, SU, true);
    const { turnId } = await ask(repairing(), "Show me the chart of accounts");
    const [trace] = await db`SELECT body FROM agent.turn_traces WHERE tenant_id=${T} AND turn_id=${turnId}`;
    expect(String(trace!.body)).not.toContain("chart of accounts");               // sealed
    const ex = await evo.examples(T, OWNER, { status: "candidate" });
    const repair = ex.find((e) => e.source === "repair")!;
    expect(repair).toMatchObject({ program: "next_step", signal: "args_invalid", labelled: true, gold: { tool: "kuber_accounts", args: {} }, turnId });
    expect(repair.priorTools).toEqual([]);                                          // the refused placeholder is not a prior step
    expect(repair.tools).toContain("kuber_accounts");
  });

  it("the worker purges traces past their expiry and keeps the rest", async () => {
    await db`INSERT INTO agent.turn_traces(tenant_id,turn_id,book_id,principal,outcome,body,expires_at) VALUES
      (${T},'purge-old',${B},${CTRL},'done','sealed',now() - interval '1 hour'),
      (${T},'purge-new',${B},${CTRL},'done','sealed',now() + interval '1 hour')`;
    await evo.tick();
    const left = await db`SELECT turn_id FROM agent.turn_traces WHERE tenant_id=${T} AND turn_id LIKE 'purge-%'`;
    expect(left.map((r) => r.turn_id)).toEqual(["purge-new"]);
  });

  it("a person rates their own answer: good steps and the final become candidates; nobody else may rate it", async () => {
    const { turnId } = await ask(new Scripted((_r, n) => n === 1 ? { action: "tool", tool: "kuber_accounts", args: {} } : { action: "final", draft: "Your books have accounts." }), "List my accounts please");
    await expect(evo.rate(T, ADMIN, turnId, { rating: "up" })).rejects.toThrow(/Only the person/);
    const r = await evo.rate(T, CTRL, turnId, { rating: "up" });
    expect(r.examples).toBeGreaterThanOrEqual(2);
    const ex = (await evo.examples(T, OWNER)).filter((e) => e.turnId === turnId);
    expect(ex.map((e) => e.signal).sort()).toEqual(expect.arrayContaining(["good_final", "good_step"]));
  });

  it("a failed turn needs a label before it can be accepted; a label must name an offered tool", async () => {
    await ask(new Scripted(() => { throw new ReasonerError("rejected", "x", { status: 422, code: "args_invalid", body: { tool: "kuber_ledger" } }); }), "Ledger for rent");
    const failure = (await evo.examples(T, OWNER, { status: "candidate" })).find((e) => e.source === "failure")!;
    expect(failure.labelled).toBe(false);
    await expect(evo.decideExample(T, OWNER, failure.id, { action: "accept" })).rejects.toThrow(/Label this example/);
    await expect(evo.decideExample(T, OWNER, failure.id, { action: "accept", gold: { tool: "kuber_delete_all", args: {} } })).rejects.toThrow(/not offered/);
    expect(await evo.decideExample(T, OWNER, failure.id, { action: "accept", gold: { tool: "kuber_ledger", args: { accountId: "RENT" } } })).toMatchObject({ status: "accepted", labelled: true });
    await expect(evo.examples(T, CTRL)).rejects.toThrow();                          // curation is for agent.system or settings.manage
  });
});

describe("runs, gate, approval and rollback (AGT-33, AGT-34)", () => {
  it("a run needs three accepted examples, then trains on them and tests on rows it never trained on", async () => {
    for (const e of (await evo.examples(T, OWNER, { status: "candidate", program: "next_step" })).filter((x) => x.labelled)) await evo.decideExample(T, OWNER, e.id, { action: "accept" });
    const accepted = (await evo.examples(T, OWNER, { status: "accepted", program: "next_step" })).length;
    expect(accepted).toBeGreaterThanOrEqual(3);
    const run = await evo.startRun(T, OWNER, { program: "next_step", budget: 8 });
    await expect(evo.startRun(T, OWNER, { program: "next_step" })).rejects.toThrow(/already in progress/);
    await evo.tick();
    expect(opt.sent).toHaveLength(1);
    const p = opt.sent[0]!;
    expect(p.rows.length + p.regression.length).toBe(accepted);
    const held = new Set(p.regression.map((r) => r.id));
    expect(p.rows.filter((r) => held.has(r.id))).toEqual([]);
    expect(p.incumbent).toBeNull();
    opt.state = { status: "succeeded", result: result() };
    await evo.tick();
    const o = await evo.overview(T, OWNER);
    expect(o.runs.find((r) => r.id === run.id)).toMatchObject({ status: "succeeded" });
    expect(o.artifacts[0]).toMatchObject({ status: "candidate", version: 1, gate: { passed: true, reasons: [] } });
  });

  it("the person who started the run cannot approve its candidate; a second System Owner can, and it travels with calls", async () => {
    const cand = (await evo.overview(T, OWNER)).artifacts[0]!;
    await expect(evo.approve(T, OWNER, cand.id)).rejects.toThrow(/second person/);
    await expect(evo.approve(T, ADMIN, cand.id)).rejects.toThrow();               // agent.system only
    expect(await evo.approve(T, OWNER2, cand.id)).toMatchObject({ status: "active", instructions: [expect.objectContaining({ instructions: expect.stringMatching(/required field/) })] });
    const art = await evo.activeArtifact(T, "next_step", true);
    expect(art).toMatchObject({ id: cand.id, program: "next_step", approvedBy: OWNER2, sha256: cand.sha256 });
    expect(sha(canonical(art!.content))).toBe(art!.sha256);
    const [row] = await db`SELECT content FROM agent.program_artifacts WHERE tenant_id=${T} AND artifact_id=${cand.id}`;
    expect(String(row!.content)).not.toContain("required field");                 // sealed at rest
  });

  it("a candidate that regresses is blocked with reasons; one measured against an old incumbent is stale", async () => {
    opt.state = { status: "running" };
    const blockedRun = await evo.startRun(T, OWNER, { program: "next_step" });
    await evo.tick();
    expect(opt.sent.at(-1)!.incumbent?.id).toBe((await evo.overview(T, OWNER)).active.next_step);
    opt.state = { status: "succeeded", result: result({ candidate: 0.5, hardFailures: { incumbent: 0, candidate: 1 }, regressions: ["a", "b"] }) };
    await evo.tick();
    const blocked = (await evo.overview(T, OWNER)).artifacts.find((a) => a.runId === blockedRun.id)!;
    expect(blocked.status).toBe("blocked");
    expect(blocked.gate.reasons.join(" ")).toMatch(/hard failures.*below the version in use/s);
    await expect(evo.approve(T, OWNER2, blocked.id)).rejects.toThrow(/did not pass the promotion gate/);
    await evo.reject(T, OWNER2, blocked.id, "regresses");

    // Measured against v1; then v1 is rolled back before approval: stale.
    opt.state = { status: "running" };
    const r3 = await evo.startRun(T, OWNER, { program: "next_step" });
    await evo.tick();
    opt.state = { status: "succeeded", result: result({}, { before: 0.6, after: 0.9 }, { self: { signature: { instructions: "Version three." }, demos: [] } }) };
    await evo.tick();
    const v3 = (await evo.overview(T, OWNER)).artifacts.find((a) => a.runId === r3.id)!;
    expect(await evo.rollback(T, OWNER2, "next_step", "check the old behaviour")).toMatchObject({ active: null });
    expect(await evo.activeArtifact(T, "next_step")).toBeNull();
    await expect(evo.approve(T, OWNER2, v3.id)).rejects.toThrow(/Run again/);
  });

  it("gate rules: size, digits, no improvement", () => {
    const ok = result();
    expect(gate(ok, 1000, "x").passed).toBe(true);
    expect(gate(ok, 200 * 1024, "x").reasons.join()).toMatch(/KiB/);
    expect(gate(ok, 1000, "acct 123456789012").reasons.join()).toMatch(/digits/);
    expect(gate(result({ candidate: 0.7 }, { before: 0.6, after: 0.6 }), 1000, "x").reasons.join()).toMatch(/no better/);
  });

  it("a middleware restart fails the run, and settings are agent.system's", async () => {
    opt.state = { status: "running" };
    const r = await evo.startRun(T, OWNER, { program: "next_step" });
    await evo.tick();
    opt.status = async () => null as never;
    await evo.tick();
    expect((await evo.overview(T, OWNER)).runs.find((x) => x.id === r.id)).toMatchObject({ status: "failed", error: expect.stringMatching(/restarted/) });
    await expect(evo.setSettings(T, ADMIN, { schedule: "weekly", minNewExamples: 5 })).rejects.toThrow();
    expect(await evo.setSettings(T, OWNER, { schedule: "weekly", minNewExamples: 5 })).toMatchObject({ schedule: "weekly", minNewExamples: 5 });
  });
});

describe("agent-written skills (AGT-35)", () => {
  const instructions = "1. Pull the supplier statement and the payables ledger for the same period.\n2. Match invoices by number, then by amount and date within 3 days.\n3. List unmatched items both ways and hand them to the controller.";
  it("the agent writes a skill; a second Admin approves it; the next task finds and loads it", async () => {
    await enrol(cell, T, ["admin:ana"]);
    await ask(new Scripted((_r, n) => n === 1 ? { action: "tool", tool: "kuber_propose_skill", args: { name: "Supplier statement match", description: "Reconcile a supplier statement with the payables ledger", instructions, rationale: "Today's reconciliation needed this method and no skill had it." } }
      : { action: "final", draft: "I wrote the method down for review." }), "Reconcile the supplier statement and write the method down");
    const ws = new WorkspaceSkills(cell);
    const [s] = await ws.list(T, ADMIN);
    expect(s).toMatchObject({ id: "ws-supplier-statement-match", version: 1, status: "proposed", proposedFor: CTRL });
    await expect(ws.decide(T, CTRL, s!.id, 1, { action: "approve", mode: "auto" })).rejects.toThrow();   // a Controller does not decide skills
    await ws.decide(T, "admin:ana", s!.id, 1, { action: "approve", mode: "auto" });
    let found = "", loaded = "";
    await ask(new Scripted((req, n) => {
      if (n === 1) return { action: "tool", tool: "kuber_find_skills", args: { query: "supplier statement" } };
      if (n === 2) { found = req.steps.at(-1)!.output; return { action: "tool", tool: "kuber_use_skill", args: { skillId: "ws-supplier-statement-match" } }; }
      loaded = req.steps.at(-1)!.output; return { action: "final", draft: "Done." };
    }), "Reconcile the supplier statement for October");
    expect(found).toContain("ws-supplier-statement-match");
    expect(loaded).toContain("Match invoices by number");
    expect(loaded).toContain("approved by admin:ana");
  });

  it("refuses secrets and long digit runs, and a refinement is a new version that waits for review", async () => {
    const ws = new WorkspaceSkills(cell);
    const d = { name: "Supplier statement match", description: "Reconcile a supplier statement", instructions, rationale: "needed" };
    await expect(ws.propose(T, B, CTRL, { ...d, instructions: instructions + "\npassword: hunter2" }, null)).rejects.toThrow(/credential/);
    await expect(ws.propose(T, B, CTRL, { ...d, instructions: instructions + "\nAccount 123456789012" }, null)).rejects.toThrow(/digits/);
    const v2 = await ws.propose(T, B, CTRL, { ...d, instructions: instructions + "\n4. Record the agreed differences.", refines: "ws-supplier-statement-match" }, null);
    expect(v2).toMatchObject({ id: "ws-supplier-statement-match", version: 2 });
    expect((await ws.available(T)).find((x) => x.id === v2.id)?.digest).not.toBe(v2.digest);   // v1 stays in use until v2 is approved
    const own = await ws.propose(T, B, ADMIN, { ...d, name: "Accrual review" }, null);
    await expect(ws.decide(T, ADMIN, own.id, own.version, { action: "approve" })).rejects.toThrow(/second person/);
  });
});
