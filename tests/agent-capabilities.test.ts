/**
 * Phase 5 (AGT-31): capability installs pinned to a version. The agent asks to install a reviewed skill
 * or a configured connector's tool; the request is pinned to the version found (content digest, or the
 * connector credential's version); an Admin decides skills and a System Owner connector tools; a version
 * that changed is refused as stale; an install is available from the next task segment, not the one
 * running. Deterministic: a scripted Reasoner, no model or network calls.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { Copilot, StubGovernance, type Cell, type NextStep, type NextStepRequest } from "@kuber/core";
import { Capabilities } from "../apps/core/src/agent/capabilities.ts";
import { Collaboration } from "../apps/core/src/agent/collab.ts";
import { skills } from "../apps/core/src/skills/catalogue.ts";
import { startCell, enrol } from "./helpers.ts";

const T = "agentcaps", B = "main", CTRL = "controller:asha", ADMIN = "admin:ali", OWNER = "system_owner:sam", STAFF = "staff:pia";
const clock = { value: "2026-11-14" };
let cell: Cell, stop: () => Promise<void>, db: ReturnType<typeof postgres>;
const skill = skills.find((s) => s.status === "imported")!;
const other = skills.find((s) => s.status === "imported" && s.id !== skill.id)!;
const offered = () => [{ connector: "bankfeed", tools: ["list_transactions", "get_balance", "list_mandates"] }];
const caps = () => new Capabilities(cell, offered);
const words = (s: string) => s.split(/[^a-zA-Z0-9]+/).filter((w) => w.length > 3).slice(0, 3).join(" ");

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
const credential = (allow: string[], endpoint = "https://mcp.bankfeed.example.com/mcp") =>
  ({ endpoint, headers: { authorization: "Bearer test-only" }, books: [B], allow, modelLocation: "in", expiresAt: "2030-01-01T00:00:00Z" });

beforeAll(async () => {
  const started = await startCell(clock);
  ({ cell, stop } = started);
  db = postgres(started.db.ownerUrl, { max: 1, onnotice: () => undefined });
  await enrol(cell, T, [CTRL, ADMIN, OWNER, STAFF]);
  await cell.gl.openBook(T, B, T, "company", CTRL);
}, 120_000);
afterAll(async () => { await db?.end(); await stop?.(); });

describe("capability installs", () => {
  it("the agent finds a reviewed skill that is not installed and asks for it, pinned to its content", async () => {
    let found = "";
    const rs = new Scripted((req, n) => {
      if (n === 1) return { action: "tool", tool: "kuber_find_skills", args: { query: words(skill.name + " " + skill.description) } };
      if (n === 2) { found = req.steps.at(-1)!.output; return { action: "tool", tool: "kuber_request_capability", args: { need: `the ${skill.name} method`, install: { kind: "skill", id: skill.id } } }; }
      return { action: "final", draft: "I asked an Admin to install the skill; it will be there for the next task." };
    });
    const copilot = new Copilot(cell, rs as never, null, () => clock.value, new StubGovernance(cell));
    const r = await copilot.ask({ tenant: T, book: B, principal: CTRL }, "Get the vendor reconciliation done using the right method", [], { mode: "finance", budget: "task", sessionId: "5d8a0a5e-6a43-4c5e-9a43-2a3b7f0e1c11" });
    expect(found).toMatch(/not installed in this workspace/);
    expect(found).toContain(skill.id);
    expect(rs.requests[2]!.steps.at(-1)!.output).toMatch(/Install requested .* to the admin.*pinned to content [0-9a-f]{12}.*next task/);
    expect(r.reply).toMatch(/asked an Admin/);
    const [row] = await db`SELECT * FROM agent.capability_installs WHERE tenant_id=${T} AND ref=${skill.id}`;
    expect(row).toMatchObject({ kind: "skill", version: skill.digest, status: "requested", requested_by: CTRL });
    const toAdmin = await new Collaboration(cell).handOffs(T, B, ADMIN);
    expect(toAdmin.toMe.find((h) => h.id === row!.handoff_id)).toMatchObject({ kind: "capability", title: `Install skill: ${skill.name}`.slice(0, 200), detail: expect.stringMatching(/Pinned version: content/) });
    // Asking twice for the same version is refused while it waits.
    await expect(caps().request(T, B, CTRL, { kind: "skill", id: skill.id }, { need: "again" }, null)).rejects.toMatchObject({ statusCode: 409 });
  });

  it("an Admin installs it; a segment already running does not get it, the next one does", async () => {
    const id = ((await db`SELECT install_id FROM agent.capability_installs WHERE tenant_id=${T} AND ref=${skill.id}`)[0] as { install_id: string }).install_id;
    await expect(caps().decide(T, OWNER, id, "install")).rejects.toThrow();                     // a System Owner does not decide skills
    await expect(caps().list(T, STAFF)).rejects.toMatchObject({ statusCode: 403 });
    expect((await caps().list(T, ADMIN)).map((x) => x.id)).toContain(id);

    let midRun = "";
    const rs = new Scripted(async (req, n) => {
      if (n === 1) { await caps().decide(T, ADMIN, id, "install", { mode: "auto" }); return { action: "tool", tool: "kuber_find_skills", args: { query: words(skill.name + " " + skill.description) } }; }
      if (n === 2) { midRun = req.steps.at(-1)!.output; return { action: "final", draft: "Done." }; }
      return { action: "final", draft: "Done." };
    });
    await new Copilot(cell, rs as never, null, () => clock.value, new StubGovernance(cell)).ask({ tenant: T, book: B, principal: CTRL }, "Which method should the vendor reconciliation follow", [], { mode: "finance", budget: "task" });
    expect(midRun).not.toContain(`"id":"${skill.id}"`);                                       // installed after this segment began
    const modes = await cell.identity.skillModes(T);
    expect(modes.find((m) => m.skill_id === skill.id)).toMatchObject({ mode: "auto", content_digest: skill.digest });
    const decided = (await caps().list(T, ADMIN)).find((x) => x.id === id)!;
    expect(decided).toMatchObject({ status: "installed", mode: "auto", decidedBy: ADMIN });
    expect((await new Collaboration(cell).handOffs(T, B, CTRL)).fromMe.find((h) => h.id === decided.handOffId)).toMatchObject({ status: "done", decision: expect.stringMatching(/available from the next task/) });

    let next = "";
    const rs2 = new Scripted((req, n) => n === 1 ? { action: "tool", tool: "kuber_find_skills", args: { query: words(skill.name + " " + skill.description) } } : (next = req.steps.at(-1)!.output, { action: "final", draft: "Done." }));
    await new Copilot(cell, rs2 as never, null, () => clock.value, new StubGovernance(cell)).ask({ tenant: T, book: B, principal: CTRL }, "Which method should the vendor reconciliation follow", [], { mode: "finance", budget: "task" });
    expect(next).toContain(`"id":"${skill.id}"`);
    await expect(caps().request(T, B, CTRL, { kind: "skill", id: skill.id }, { need: "again" }, null)).rejects.toThrow(/already installed/);
  });

  it("a skill whose content changed since the request is refused as stale", async () => {
    const r = await caps().request(T, B, CTRL, { kind: "skill", id: other.id }, { need: "another method" }, null);
    await db`UPDATE agent.capability_installs SET version=${"0".repeat(64)} WHERE tenant_id=${T} AND install_id=${r.id}`;   // as if the catalogue moved on after the request
    await expect(caps().decide(T, ADMIN, r.id, "install")).rejects.toMatchObject({ statusCode: 409 });
    expect((await caps().list(T, ADMIN)).find((x) => x.id === r.id)!.status).toBe("stale");
    expect((await cell.identity.skillModes(T)).some((m) => m.skill_id === other.id && m.mode !== "deny")).toBe(false);
  });

  it("a connector tool is allowed by a System Owner at the version requested, and refused when the connector changed", async () => {
    await cell.identity.setConnectorCredential(T, OWNER, "bankfeed", credential(["list_transactions"]) as never);
    await expect(caps().request(T, B, CTRL, { kind: "connector", connector: "bankfeed", tool: "wire_money" }, { need: "x" }, null)).rejects.toMatchObject({ statusCode: 404 });
    await expect(caps().request(T, B, CTRL, { kind: "connector", connector: "bankfeed", tool: "list_transactions" }, { need: "x" }, null)).rejects.toThrow(/already allowed/);
    const r = await caps().request(T, B, CTRL, { kind: "connector", connector: "bankfeed", tool: "get_balance" }, { need: "today's bank balance" }, null);
    expect(r).toMatchObject({ kind: "connector", decider: "system_owner", version: "1", endpoint: "https://mcp.bankfeed.example.com/mcp" });
    await expect(caps().decide(T, ADMIN, r.id, "install")).rejects.toThrow();                  // an Admin does not decide connector tools
    expect((await caps().decide(T, OWNER, r.id, "install")).status).toBe("installed");
    expect(await cell.identity.connectorVersion(T, "bankfeed")).toMatchObject({ version: 2, allow: ["list_transactions", "get_balance"] });

    const s = await caps().request(T, B, CTRL, { kind: "connector", connector: "bankfeed", tool: "list_mandates" }, { need: "mandates" }, null);
    await cell.identity.setConnectorCredential(T, OWNER, "bankfeed", credential(["list_transactions", "get_balance"], "https://mcp2.bankfeed.example.com/mcp") as never);
    await expect(caps().decide(T, OWNER, s.id, "install")).rejects.toMatchObject({ statusCode: 409 });
    expect((await caps().list(T, OWNER)).find((x) => x.id === s.id)!.status).toBe("stale");
    expect((await cell.identity.connectorVersion(T, "bankfeed"))!.allow).not.toContain("list_mandates");
    // Declining closes the request and tells the person who asked.
    const d = await caps().request(T, B, CTRL, { kind: "connector", connector: "bankfeed", tool: "list_mandates" }, { need: "mandates" }, null);
    expect((await caps().decide(T, OWNER, d.id, "decline", { note: "Not needed for now." })).status).toBe("declined");
    expect((await new Collaboration(cell).handOffs(T, B, CTRL)).fromMe.find((h) => h.id === d.handOffId)).toMatchObject({ status: "declined", decision: "Not needed for now." });
  });
});
