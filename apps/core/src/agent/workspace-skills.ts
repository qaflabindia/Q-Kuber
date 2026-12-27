/**
 * Skills the agent writes from its own work (AGT-35). When the agent finishes work by a method no
 * approved skill covers, or finds that a skill it used needed correcting, it may write the method down
 * with kuber_propose_skill. The proposal is a new version of a workspace skill (id "ws-<name>"):
 *
 *   screened   the text passes the injection screen, holds no credential-like strings and no long
 *              digit runs (account or phone numbers), and keeps to the size limits;
 *   pinned     its content digest is fixed when proposed; a refinement is a new version, and the
 *              approved version stays in use until the new one is approved;
 *   decided    by an Admin (settings.manage) other than the person the agent wrote it for. Approval
 *              sets the version's mode (Auto or Approve) in the same Deny/Approve/Auto gate as the
 *              imported catalogue (AGT-14), so using it is requested, consumed and audited the same way;
 *   bounded    like every skill, its instructions are untrusted data for the model: they add no tool,
 *              no permission and no authority.
 *
 * The text is sealed in agent.workspace_skills; AgentWorkspaceSkillChanged carries ids and digests only.
 */
import { createHash } from "node:crypto";
import type { TransactionSql } from "postgres";
import type { Migration } from "@kuber/eventstore";
import { rlsForTables } from "@kuber/identity";
import type { Cell } from "../cell.ts";
import { Collaboration } from "./collab.ts";

export const WORKSPACE_SKILL_MIGRATIONS: Migration[] = [{ id: "agent-workspace-skills-001", sql: `
CREATE TABLE agent.workspace_skills (
 tenant_id TEXT NOT NULL, skill_id TEXT NOT NULL, version INT NOT NULL, digest TEXT NOT NULL, book_id TEXT NOT NULL,
 body TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('proposed','approved','rejected','superseded')),
 proposed_for TEXT NOT NULL, task_id TEXT, handoff_id UUID, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 decided_by TEXT, decided_at TIMESTAMPTZ, mode TEXT CHECK(mode IN ('auto','approve')), note TEXT,
 PRIMARY KEY(tenant_id,skill_id,version), UNIQUE(tenant_id,digest));
CREATE UNIQUE INDEX workspace_skills_one_approved ON agent.workspace_skills(tenant_id,skill_id) WHERE status='approved';
` + rlsForTables("agent", ["workspace_skills"]) }];

export const SKILL_LIMITS = { name: 80, description: 300, instructionsMin: 120, instructionsMax: 8000, rationale: 600 } as const;
const CREDENTIAL = /(sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|xox[abp]-[A-Za-z0-9-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|\bpassword\s*[:=]\s*\S+)/i;
const fail = (message: string, statusCode = 409) => Object.assign(new Error(message), { statusCode });
const bodyCtx = (id: string, v: number) => `agent.workspace_skills|${id}|${v}`;
export const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
export const isWorkspaceSkill = (id: string) => /^ws-[a-z0-9-]{1,60}$/.test(id);

export interface SkillDraft { name: string; description: string; instructions: string; rationale: string; refines?: string }
interface Body { name: string; description: string; instructions: string; rationale: string; refines: string | null }
/** The text that is pinned and later given to the model. */
export const skillText = (b: Pick<Body, "name" | "description" | "instructions">) => `# ${b.name}\n\n${b.description}\n\n${b.instructions}\n`;
type SkillRow = { skill_id: string; version: number; digest: string; book_id: string; body: string; status: string; proposed_for: string; task_id: string | null;
  handoff_id: string | null; created_at: Date; decided_by: string | null; decided_at: Date | null; mode: "auto" | "approve" | null; note: string | null };

export class WorkspaceSkills {
  constructor(private cell: Cell) {}

  /** The agent, working for `person`, proposes a new skill or a new version of one. */
  async propose(tenant: string, book: string, person: string, d: SkillDraft, taskId: string | null, screen: (t: string) => string | null = () => null) {
    await this.cell.identity.authorize(tenant, person, "self", { book });
    const b: Body = { name: d.name.trim(), description: d.description.trim(), instructions: d.instructions.trim(), rationale: d.rationale.trim(), refines: d.refines?.trim() || null };
    if (!b.name || b.name.length > SKILL_LIMITS.name) throw fail(`Give the skill a name of at most ${SKILL_LIMITS.name} characters.`, 400);
    if (!b.description || b.description.length > SKILL_LIMITS.description) throw fail(`Describe the skill in at most ${SKILL_LIMITS.description} characters.`, 400);
    if (b.instructions.length < SKILL_LIMITS.instructionsMin || b.instructions.length > SKILL_LIMITS.instructionsMax) throw fail(`The instructions must be ${SKILL_LIMITS.instructionsMin} to ${SKILL_LIMITS.instructionsMax} characters: a method someone else could follow.`, 400);
    if (!b.rationale || b.rationale.length > SKILL_LIMITS.rationale) throw fail(`Say in at most ${SKILL_LIMITS.rationale} characters what work showed this method is needed.`, 400);
    const all = `${b.name}\n${b.description}\n${b.instructions}\n${b.rationale}`;
    const refused = screen(all);
    if (refused) throw fail(`The skill text was refused: ${refused}`, 400);
    if (CREDENTIAL.test(all)) throw fail("The skill text holds something that looks like a credential; skills may not carry secrets.", 400);
    if (/\d{9,}/.test(all)) throw fail("The skill text holds a long run of digits (an account or phone number?); write the method without personal data.", 400);
    const id = b.refines ?? `ws-${slug(b.name)}`;
    if (!isWorkspaceSkill(id) || id === "ws-") throw fail(b.refines ? "Only a skill written in this workspace (id ws-…) can be refined this way." : "The skill name needs letters or digits.", 400);
    const digest = createHash("sha256").update(skillText(b)).digest("hex");
    const keys = await this.cell.store.keys(tenant);
    const out = await this.cell.store.tenantTx(tenant, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`ws-skill|${tenant}|${id}`}))`;
      const [dup] = await tx<{ skill_id: string; version: number; status: string }[]>`SELECT skill_id,version,status FROM agent.workspace_skills WHERE tenant_id=${tenant} AND digest=${digest}`;
      if (dup) throw fail(`This exact text is already ${dup.skill_id} version ${dup.version} (${dup.status}).`);
      const existing = await tx<{ version: number; status: string }[]>`SELECT version,status FROM agent.workspace_skills WHERE tenant_id=${tenant} AND skill_id=${id} ORDER BY version`;
      if (b.refines && !existing.length) throw fail(`There is no workspace skill ${id} to refine.`, 404);
      if (existing.filter((e) => e.status === "proposed").length >= 3) throw fail(`${id} already has 3 versions waiting for review.`);
      const version = (existing.at(-1)?.version ?? 0) + 1;
      await tx`INSERT INTO agent.workspace_skills(tenant_id,skill_id,version,digest,book_id,body,status,proposed_for,task_id)
        VALUES(${tenant},${id},${version},${digest},${book},${keys.sealJson(b, bodyCtx(id, version))},'proposed',${person},${taskId})`;
      await this.event(tx, tenant, id, { skillId: id, version, digest, status: "proposed", by: person }, person);
      return { id, version, digest };
    });
    // The Admin's inbox carries the review, like any other capability decision.
    const h = await new Collaboration(this.cell).handOff(tenant, book, person, { kind: "capability", toRole: "admin", taskId: taskId && /^[0-9a-f-]{36}$/.test(taskId) ? taskId : null,
      title: `Review a skill the agent wrote: ${b.name}`.slice(0, 200),
      detail: [`${out.id} version ${out.version} (content ${digest.slice(0, 12)})`, `Why: ${b.rationale}`, "Approve or reject it in Settings → Agent learning."].join("\n") }).catch(() => null);
    if (h) await this.cell.store.tenantTx(tenant, (tx) => tx`UPDATE agent.workspace_skills SET handoff_id=${h.id} WHERE tenant_id=${tenant} AND skill_id=${out.id} AND version=${out.version}`);
    return out;
  }

  async list(tenant: string, principal: string) {
    await this.cell.identity.authorize(tenant, principal, "settings.manage", { allBooks: true });
    const [rows, modes] = await Promise.all([
      this.cell.store.tenantTx(tenant, (tx) => tx<SkillRow[]>`SELECT * FROM agent.workspace_skills WHERE tenant_id=${tenant} ORDER BY (status='proposed') DESC, skill_id, version DESC LIMIT 200`),
      this.cell.identity.skillModes(tenant)]);
    const keys = await this.cell.store.keys(tenant);
    return rows.map((r) => {
      const b = keys.openJson<Body>(r.body, bodyCtx(r.skill_id, r.version)), m = modes.find((x) => x.skill_id === r.skill_id);
      return { id: r.skill_id, version: r.version, digest: r.digest, status: r.status, ...b, proposedFor: r.proposed_for, taskId: r.task_id, createdAt: r.created_at.toISOString(),
        decidedBy: r.decided_by, decidedAt: r.decided_at?.toISOString() ?? null, mode: r.status === "approved" && m?.content_digest === r.digest ? m.mode : r.mode, note: r.note };
    });
  }

  /** Approve (in Auto or Approve mode) or reject one proposed version. */
  async decide(tenant: string, principal: string, id: string, version: number, input: { action: "approve" | "reject"; mode?: "auto" | "approve"; note?: string }) {
    await this.cell.identity.authorize(tenant, principal, "settings.manage", { allBooks: true });
    const [r] = await this.cell.store.tenantTx(tenant, (tx) => tx<SkillRow[]>`SELECT * FROM agent.workspace_skills WHERE tenant_id=${tenant} AND skill_id=${id} AND version=${version}`);
    if (!r) throw fail("No such skill version.", 404);
    if (r.status !== "proposed") throw fail(`This version is already ${r.status}.`);
    if (r.proposed_for === principal) throw fail("A second person must decide: the agent wrote this skill while working for you.", 403);
    if (input.action === "reject" && (input.note ?? "").trim().length < 3) throw fail("Give a reason.", 400);
    const mode = input.mode ?? "approve";
    if (input.action === "approve") {
      // The same gate as imported skills: the version's digest and its mode, revision-checked.
      const current = (await this.cell.identity.skillModes(tenant)).find((m) => m.skill_id === id);
      await this.cell.identity.setSkillMode(tenant, principal, id, r.digest, mode, current?.revision ?? 0);
    }
    await this.cell.store.tenantTx(tenant, async (tx) => {
      if (input.action === "approve") {
        const prev = await tx<{ version: number; digest: string }[]>`UPDATE agent.workspace_skills SET status='superseded' WHERE tenant_id=${tenant} AND skill_id=${id} AND status='approved' RETURNING version,digest`;
        for (const p of prev) await this.event(tx, tenant, id, { skillId: id, version: p.version, digest: p.digest, status: "superseded", by: principal }, principal);
      }
      const status = input.action === "approve" ? "approved" : "rejected";
      await tx`UPDATE agent.workspace_skills SET status=${status}, decided_by=${principal}, decided_at=now(), mode=${input.action === "approve" ? mode : null}, note=${input.note?.trim().slice(0, 300) || null}
        WHERE tenant_id=${tenant} AND skill_id=${id} AND version=${version}`;
      await this.event(tx, tenant, id, { skillId: id, version, digest: r.digest, status, by: principal }, principal);
    });
    if (r.handoff_id) await new Collaboration(this.cell).closeCapability(tenant, r.book_id, principal, r.handoff_id, input.action === "approve" ? "done" : "declined",
      input.action === "approve" ? `Approved ${id} version ${version} in ${mode} mode; available from the next task.` : `Rejected: ${input.note?.trim() ?? ""}`).catch(() => undefined);
    return { id, version, status: input.action === "approve" ? "approved" : "rejected", mode: input.action === "approve" ? mode : null };
  }

  /** Approved workspace skills whose mode is on at their digest: what kuber_find_skills may offer. */
  async available(tenant: string): Promise<{ id: string; name: string; description: string; digest: string; mode: "approve" | "auto"; approvedAt: Date | null }[]> {
    const [rows, modes] = await Promise.all([
      this.cell.store.tenantTx(tenant, (tx) => tx<SkillRow[]>`SELECT * FROM agent.workspace_skills WHERE tenant_id=${tenant} AND status='approved'`),
      this.cell.identity.skillModes(tenant)]);
    const keys = await this.cell.store.keys(tenant);
    return rows.flatMap((r) => {
      const m = modes.find((x) => x.skill_id === r.skill_id);
      if (!m || m.mode === "deny" || m.content_digest !== r.digest) return [];
      const b = keys.openJson<Body>(r.body, bodyCtx(r.skill_id, r.version));
      return [{ id: r.skill_id, name: b.name, description: b.description, digest: r.digest, mode: m.mode as "approve" | "auto", approvedAt: r.decided_at }];
    });
  }

  /** The approved version's pinned text (digest re-checked), or null. */
  async approvedText(tenant: string, id: string): Promise<{ digest: string; text: string; version: number; approvedBy: string | null } | null> {
    const [r] = await this.cell.store.tenantTx(tenant, (tx) => tx<SkillRow[]>`SELECT * FROM agent.workspace_skills WHERE tenant_id=${tenant} AND skill_id=${id} AND status='approved'`);
    if (!r) return null;
    const b = (await this.cell.store.keys(tenant)).openJson<Body>(r.body, bodyCtx(r.skill_id, r.version)), text = skillText(b);
    if (createHash("sha256").update(text).digest("hex") !== r.digest) throw fail("The skill's text does not match its approved digest.", 500);
    return { digest: r.digest, text, version: r.version, approvedBy: r.decided_by };
  }

  private async event(tx: TransactionSql, tenant: string, id: string, data: Record<string, unknown>, by: string) {
    await this.cell.store.append("agent", tenant, { streamId: `${tenant}/agent-skills/${id}`, expected: "any", events: [{ type: "AgentWorkspaceSkillChanged", data: data as never }] } as never, { principal: by }, tx);
  }
}
