/**
 * Workspace and platform administration (ORG-03, ORG-04, ORG-06).
 *
 *   GET  /v1/tenants/:tenant/licence/history                       members.read    every licence change, newest first
 *   POST /v1/tenants/:tenant/licence/key/inspect                   settings.manage what a licence key says, and whether it would apply
 *   POST /v1/tenants/:tenant/licence/key                           settings.manage apply a licence key signed by the Q-Kuber provider
 *   GET  /v1/tenants/:tenant/platform/workspaces                   platform operator: every workspace's licence and seat use
 *   PUT  /v1/tenants/:tenant/platform/workspaces/:target/licence   platform operator, fresh passkey: set another workspace's licence
 *   GET  /v1/tenants/:tenant/settings/tools                        agent.system    the tool register with this workspace's switches
 *   PUT  /v1/tenants/:tenant/settings/tools/:tool                  agent.system    switch a registered tool off (or back on) here
 *
 * A platform operator is bound by KUBER_PLATFORM_OPERATORS ({tenant, principal} pairs), holds
 * settings.manage in their own workspace, and never sets their own workspace's licence over HTTP:
 * the one who uses the seats is not the one who grants them (that stays with identity-cli).
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { stepUpFresh } from "@kuber/auth";
import { IdentityError, type Action } from "@kuber/identity";
import { MAX_GRACE_DAYS } from "@kuber/contracts";
import type { Cell } from "./cell.ts";
import type { ToolRegistration } from "./copilot/governance/contracts.ts";

type Who = (req: FastifyRequest, action: Action, scope?: { book?: string; allBooks?: boolean }) => Promise<{ tenant: string; principal: string }>;
type TP = { Params: { tenant: string; target: string } };
type ToolP = { Params: { tenant: string; tool: string } };

const LicenceKeyBody = z.strictObject({ key: z.string().min(20).max(4000) });
const PlatformLicence = z.strictObject({
  seats: z.number().int().positive().nullable(),
  plan: z.string().trim().min(1).max(40).nullable(),
  validUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  graceDays: z.number().int().min(0).max(MAX_GRACE_DAYS).default(0),
  reason: z.string().trim().min(3).max(500),
});
const ToolSwitch = z.strictObject({ disabled: z.boolean(), reason: z.string().trim().max(500).nullable().default(null) });

/** Tools a workspace may not switch off: the agent's own loop (plan, ask, hand off, find tools) runs on them. */
const isEssential = (t: ToolRegistration) => t.permission === "self";

export function isPlatformOperator(cell: Cell, tenant: string, principal: string) {
  return cell.platformOperators.some((o) => o.tenant === tenant && o.principal === principal);
}

export function registerAdminRoutes(app: FastifyInstance, cell: Cell, who: Who, stepUpAt: (req: FastifyRequest) => number | undefined, register: () => ToolRegistration[]) {
  app.get<{ Params: { tenant: string } }>("/v1/tenants/:tenant/licence/history", async (req) => {
    const { tenant } = await who(req, "members.read", { allBooks: true });
    return { history: await cell.identity.licenceHistory(tenant) };
  });
  app.post<{ Params: { tenant: string } }>("/v1/tenants/:tenant/licence/key/inspect", async (req) => {
    const { tenant } = await who(req, "settings.manage", { allBooks: true });
    return cell.identity.inspectLicenceKey(tenant, LicenceKeyBody.parse(req.body).key);
  });
  app.post<{ Params: { tenant: string } }>("/v1/tenants/:tenant/licence/key", async (req) => {
    const { tenant, principal } = await who(req, "settings.manage", { allBooks: true });
    return cell.identity.applyLicenceKey(tenant, principal, LicenceKeyBody.parse(req.body).key);
  });

  const operator = async (req: FastifyRequest) => {
    const w = await who(req, "settings.manage", { allBooks: true });
    if (!isPlatformOperator(cell, w.tenant, w.principal)) throw new IdentityError("not_platform_operator", "This account is not a platform operator of this Q-Kuber deployment", 403);
    return w;
  };
  app.get<{ Params: { tenant: string } }>("/v1/tenants/:tenant/platform/workspaces", async (req) => {
    await operator(req);
    return { workspaces: await cell.identity.platformWorkspaces() };
  });
  app.put<TP>("/v1/tenants/:tenant/platform/workspaces/:target/licence", async (req) => {
    const { tenant, principal } = await operator(req);
    const target = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/).parse(req.params.target);
    if (target === tenant) throw new IdentityError("own_workspace", "A platform operator does not set their own workspace's licence: the provider does that with identity-cli", 403);
    if (!stepUpFresh({ principal, su: stepUpAt(req) })) throw new IdentityError("step_up_required", "Confirm with your passkey before changing a workspace's licence", 403);
    const b = PlatformLicence.parse(req.body);
    const known = (await cell.identity.platformWorkspaces()).some((w) => w.tenant === target);
    if (!known) throw new IdentityError("workspace_not_found", `no workspace ${target} in this deployment`, 404);
    return cell.identity.setLicence(target, principal, { seats: b.seats, plan: b.plan, validUntil: b.validUntil, graceDays: b.graceDays },
      { operator: `${tenant}/${principal}`, reason: b.reason });
  });

  app.get<{ Params: { tenant: string } }>("/v1/tenants/:tenant/settings/tools", async (req) => {
    const { tenant } = await who(req, "agent.system", { allBooks: true });
    const switches = new Map((await cell.identity.toolSwitches(tenant)).map((s) => [s.tool, s]));
    return { tools: register().map((t) => {
      const s = switches.get(t.name);
      return { ...t, essential: isEssential(t), workspaceDisabled: s?.disabled ?? false, reason: s?.reason ?? null, updatedBy: s?.updatedBy ?? null, updatedAt: s?.updatedAt ?? null };
    }) };
  });
  app.put<ToolP>("/v1/tenants/:tenant/settings/tools/:tool", async (req) => {
    const { tenant, principal } = await who(req, "agent.system", { allBooks: true });
    const t = register().find((r) => r.name === req.params.tool);
    if (!t) throw new IdentityError("tool_not_registered", `tool ${req.params.tool} is not in the tool register`, 404);
    const b = ToolSwitch.parse(req.body);
    if (b.disabled && isEssential(t)) throw new IdentityError("tool_essential", `${t.name} runs the agent's own loop and cannot be switched off; halt the copilot instead`, 409);
    await cell.identity.setToolSwitch(tenant, principal, t.name, b.disabled, b.reason);
    return { tool: t.name, workspaceDisabled: b.disabled };
  });
}
