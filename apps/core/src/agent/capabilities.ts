/**
 * Capability installs (AGT-31). When a task needs a skill the workspace has not switched on, or a tool
 * of a configured connector that is not allowed yet, the agent asks for it to be installed. The request
 * is pinned to the exact version the agent found: a skill's content digest, or the connector
 * credential's version. A person decides:
 *
 *   skill      an Admin (settings.manage) installs it in Auto or Approve mode at the requested digest;
 *   connector  a System Owner (agent.system) allows the tool on the connector at the requested version.
 *
 * If the skill text or the connector changed since the request, installing is refused (the request is
 * marked stale) and the agent must ask again, so nothing is approved that nobody reviewed. An install
 * becomes available to the next task segment, never to one already running. The request travels as a
 * capability hand-off to the deciding role, and closing it tells the person who asked.
 */
import { randomUUID } from "node:crypto";
import type { Migration } from "@kuber/eventstore";
import { rlsForTables } from "@kuber/identity";
import type { Cell } from "../cell.ts";
import { Collaboration } from "./collab.ts";
import { skillById, skills as SKILLS } from "../skills/catalogue.ts";

export const CAPABILITY_MIGRATIONS: Migration[] = [{ id: "agent-capabilities-001", sql: `
CREATE TABLE agent.capability_installs (
 tenant_id TEXT NOT NULL, install_id UUID NOT NULL, book_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('skill','connector')), ref TEXT NOT NULL, tool TEXT, version TEXT NOT NULL, endpoint TEXT,
 requested_by TEXT NOT NULL, task_id TEXT, handoff_id UUID NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('requested','installed','declined','stale')),
 mode TEXT CHECK(mode IN ('auto','approve')), decided_by TEXT, decided_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,install_id)
);
CREATE INDEX capability_installs_open ON agent.capability_installs(tenant_id,status,created_at DESC);
` + rlsForTables("agent", ["capability_installs"]) }];

const conflict = (message: string, statusCode = 409) => Object.assign(new Error(message), { statusCode });
export type InstallTarget = { kind: "skill"; id: string } | { kind: "connector"; connector: string; tool: string };
export interface CapabilityInstall { id: string; book: string; kind: "skill" | "connector"; ref: string; name: string; tool: string | null; version: string; endpoint: string | null;
  requestedBy: string; taskId: string | null; handOffId: string; status: "requested" | "installed" | "declined" | "stale"; mode: "auto" | "approve" | null;
  decidedBy: string | null; decidedAt: string | null; createdAt: string;
  /** Who decides: an Admin for a skill, a System Owner for a connector tool. */
  decider: "admin" | "system_owner" }
type Row = { install_id: string; book_id: string; kind: "skill" | "connector"; ref: string; tool: string | null; version: string; endpoint: string | null; requested_by: string; task_id: string | null;
  handoff_id: string; status: CapabilityInstall["status"]; mode: CapabilityInstall["mode"]; decided_by: string | null; decided_at: Date | null; created_at: Date };

/** The skills the agent may ask to install: imported (content reviewed) and not switched on at their current digest. */
export async function installableSkills(cell: Cell, tenant: string, query: string): Promise<{ id: string; name: string; description: string; version: string }[]> {
  const modes = new Map((await cell.identity.skillModes(tenant)).map((m) => [m.skill_id, m]));
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  return SKILLS.filter((sk) => { const m = modes.get(sk.id); return sk.status === "imported" && (!m || m.mode === "deny" || m.content_digest !== sk.digest); })
    .map((sk) => ({ sk, score: words.reduce((n, w) => n + (`${sk.name} ${sk.description}`.toLowerCase().includes(w) ? 1 : 0), 0) }))
    .filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 5)
    .map(({ sk }) => ({ id: sk.id, name: sk.name, description: sk.description.slice(0, 300), version: sk.digest }));
}

export class Capabilities {
  constructor(private cell: Cell, private connectorTools: (tenant: string) => { connector: string; tools: string[] }[] = () => []) {}

  /** The agent asks, for the person it works for, that a pinned version be installed. */
  async request(tenant: string, book: string, person: string, target: InstallTarget, why: { need: string; example?: string; tried?: string }, taskId: string | null): Promise<CapabilityInstall> {
    await this.cell.identity.authorize(tenant, person, "self", { book });
    let ref: string, tool: string | null = null, version: string, endpoint: string | null = null, name: string;
    if (target.kind === "skill") {
      const sk = skillById.get(target.id);
      if (!sk || sk.status !== "imported") throw conflict("No reviewed skill has that id. Search again with kuber_find_skills.", 404);
      const m = (await this.cell.identity.skillModes(tenant)).find((x) => x.skill_id === sk.id);
      if (m && m.mode !== "deny" && m.content_digest === sk.digest) throw conflict(`The skill "${sk.name}" is already installed; use it with kuber_use_skill.`);
      ref = sk.id; version = sk.digest; name = sk.name;
    } else {
      const offered = this.connectorTools(tenant).find((c) => c.connector === target.connector);
      if (!offered || !offered.tools.includes(target.tool)) throw conflict(`The connector ${target.connector} does not offer ${target.tool} in this deployment.`, 404);
      const v = await this.cell.identity.connectorVersion(tenant, target.connector);
      if (!v?.active) throw conflict(`The connector ${target.connector} has no active credential; a System Owner must configure it first.`);
      if (v.allow.includes(target.tool)) throw conflict(`${target.tool} is already allowed on ${target.connector}.`);
      ref = target.connector; tool = target.tool; version = String(v.version); endpoint = v.endpoint; name = `${target.connector} · ${target.tool}`;
    }
    const [dup] = await this.cell.store.tenantTx(tenant, (tx) => tx<{ n: number }[]>`SELECT count(*)::int AS n FROM agent.capability_installs WHERE tenant_id=${tenant} AND kind=${target.kind} AND ref=${ref} AND tool IS NOT DISTINCT FROM ${tool} AND version=${version} AND status='requested'`);
    if (dup!.n) throw conflict(`Installing ${name} is already requested and waits for a decision.`);
    const decider = target.kind === "skill" ? "admin" : "system_owner";
    const h = await new Collaboration(this.cell).handOff(tenant, book, person, { kind: "capability", toRole: decider, taskId: taskId && /^[0-9a-f-]{36}$/.test(taskId) ? taskId : null,
      title: `Install ${target.kind === "skill" ? "skill" : "connector tool"}: ${name}`.slice(0, 200),
      detail: [`Pinned version: ${target.kind === "skill" ? `content ${version.slice(0, 12)}` : `credential version ${version}`}`, `Need: ${why.need}`, why.example && `Example: ${why.example}`, why.tried && `Tried: ${why.tried}`].filter(Boolean).join("\n") });
    const id = randomUUID();
    const [r] = await this.cell.store.tenantTx(tenant, (tx) => tx<Row[]>`INSERT INTO agent.capability_installs(tenant_id,install_id,book_id,kind,ref,tool,version,endpoint,requested_by,task_id,handoff_id,status)
      VALUES(${tenant},${id},${book},${target.kind},${ref},${tool},${version},${endpoint},${person},${taskId},${h.id},'requested') RETURNING *`);
    return this.view(r!);
  }

  /** Requests a person may decide (skills for settings.manage, connector tools for agent.system), and recent decisions. */
  async list(tenant: string, principal: string): Promise<CapabilityInstall[]> {
    const kinds = [...(await this.may(tenant, principal, "settings.manage") ? ["skill"] : []), ...(await this.may(tenant, principal, "agent.system") ? ["connector"] : [])];
    if (!kinds.length) throw conflict("Capability installs are decided by an Admin (skills) or a System Owner (connector tools).", 403);
    const rows = await this.cell.store.tenantTx(tenant, (tx) => tx<Row[]>`SELECT * FROM agent.capability_installs WHERE tenant_id=${tenant} AND kind = ANY(${kinds}) ORDER BY (status='requested') DESC, created_at DESC LIMIT 100`);
    return rows.map((r) => this.view(r));
  }

  async decide(tenant: string, principal: string, id: string, action: "install" | "decline", opts: { mode?: "auto" | "approve"; note?: string } = {}): Promise<CapabilityInstall> {
    const [r] = await this.cell.store.tenantTx(tenant, (tx) => tx<Row[]>`SELECT * FROM agent.capability_installs WHERE tenant_id=${tenant} AND install_id=${id}`);
    if (!r) throw conflict("Install request not found", 404);
    const permission = r.kind === "skill" ? "settings.manage" : "agent.system";
    await this.cell.identity.authorize(tenant, principal, permission, { allBooks: true });
    if (r.status !== "requested") throw conflict(`This request is already ${r.status}.`);
    const collab = new Collaboration(this.cell);
    let status: Row["status"] = action === "install" ? "installed" : "declined", note = opts.note?.trim().slice(0, 300) ?? "", failure: Error | null = null;
    if (action === "install") {
      try {
        if (r.kind === "skill") {
          const sk = skillById.get(r.ref);
          if (!sk || sk.status !== "imported" || sk.digest !== r.version) throw Object.assign(new Error("The skill's content changed since it was requested, so this version can no longer be installed. Q-Kuber asks again for the current version when it needs it."), { statusCode: 409, stale: true });
          const current = (await this.cell.identity.skillModes(tenant)).find((m) => m.skill_id === r.ref);
          await this.cell.identity.setSkillMode(tenant, principal, r.ref, r.version, opts.mode ?? "auto", current?.revision ?? 0);
          note = note || `Installed in ${opts.mode ?? "auto"} mode at content ${r.version.slice(0, 12)}; available from the next task.`;
        } else {
          await this.cell.identity.allowConnectorTool(tenant, principal, r.ref, r.tool!, Number(r.version)).catch((e: { code?: string; message?: string }) => {
            throw e?.code === "stale_connector" ? Object.assign(new Error("The connector changed since this was requested, so this version can no longer be approved. Q-Kuber asks again when it needs the tool."), { statusCode: 409, stale: true }) : e;
          });
          note = note || `Allowed ${r.tool} on ${r.ref} (credential version ${r.version}); available from the next task.`;
        }
      } catch (e) {
        if (!(e as { stale?: boolean }).stale) throw e;
        status = "stale"; note = (e as Error).message; failure = e as Error;
      }
    }
    await this.cell.store.tenantTx(tenant, (tx) => tx`UPDATE agent.capability_installs SET status=${status}, mode=${status === "installed" && r.kind === "skill" ? opts.mode ?? "auto" : null}, decided_by=${principal}, decided_at=now() WHERE tenant_id=${tenant} AND install_id=${id}`);
    // Closing the capability hand-off tells the person who asked.
    await collab.closeCapability(tenant, r.book_id, principal, r.handoff_id, status === "installed" ? "done" : "declined", note);
    if (failure) throw failure;
    const [after] = await this.cell.store.tenantTx(tenant, (tx) => tx<Row[]>`SELECT * FROM agent.capability_installs WHERE tenant_id=${tenant} AND install_id=${id}`);
    return this.view(after!);
  }

  /** Skills installed through a request after `since`: held back from a segment that started before the install. */
  async installedSince(tenant: string, since: Date): Promise<Set<string>> {
    const rows = await this.cell.store.tenantTx(tenant, (tx) => tx<{ ref: string }[]>`SELECT ref FROM agent.capability_installs WHERE tenant_id=${tenant} AND kind='skill' AND status='installed' AND decided_at > ${since}`);
    return new Set(rows.map((r) => r.ref));
  }

  private async may(tenant: string, principal: string, permission: "settings.manage" | "agent.system") {
    try { await this.cell.identity.authorize(tenant, principal, permission, { allBooks: true }); return true; } catch { return false; }
  }

  private view(r: Row): CapabilityInstall {
    return { id: r.install_id, book: r.book_id, kind: r.kind, ref: r.ref, name: r.kind === "skill" ? skillById.get(r.ref)?.name ?? r.ref : `${r.ref} · ${r.tool}`, tool: r.tool, version: r.version, endpoint: r.endpoint,
      requestedBy: r.requested_by, taskId: r.task_id, handOffId: r.handoff_id, status: r.status, mode: r.mode, decidedBy: r.decided_by, decidedAt: r.decided_at?.toISOString() ?? null,
      createdAt: r.created_at.toISOString(), decider: r.kind === "skill" ? "admin" : "system_owner" };
  }
}
