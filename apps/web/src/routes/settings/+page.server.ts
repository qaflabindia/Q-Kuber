/**
 * Administration overview: one page for the workspace's administration areas, each with its
 * current state and a link — people and access, licence, AI and models, agent tools, skills,
 * devices, and (for those bound to them) instance control and the platform console. Each panel
 * shows only what the member's own permissions let the core return.
 */
import { error } from "@sveltejs/kit";
import { ApiError, members } from "$lib/server/api";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals }) => {
  const m = members(locals.session!);
  const me = await m.me().catch((e) => { throw e instanceof ApiError ? error(e.status, e.message) : error(502, "Q-Kuber's ledger service isn't reachable."); });
  const has = (a: string) => me.permissions.includes(a);
  const admin = ["members.read", "settings.manage", "agent.system", "instance.manage"].some(has) || !!me.platformOperator;
  if (!admin) throw error(403, "Your role does not include administration.");
  const opt = <T>(ok: boolean, p: () => Promise<T>) => (ok ? p().catch(() => null) : Promise.resolve(null));
  const [licence, people, ai, tools, devices] = await Promise.all([
    opt(has("members.read"), () => m.licence()),
    opt(has("members.read"), () => m.list()),
    opt(has("settings.manage"), () => m.adminSettings()),
    opt(has("agent.system"), () => m.tools()),
    opt(has("members.read"), () => m.devices()),
  ]);
  const active = people?.filter((p) => p.status === "active") ?? null;
  const roles = active ? Object.entries(active.reduce<Record<string, number>>((acc, p) => ({ ...acc, [p.role]: (acc[p.role] ?? 0) + 1 }), {})).sort((a, b) => b[1] - a[1]) : null;
  return {
    me: { principal: me.principal, role: me.role, platformOperator: !!me.platformOperator },
    can: { members: has("members.read"), manageMembers: has("members.manage"), settings: has("settings.manage"), tools: has("agent.system"), instance: has("instance.manage") },
    licence, roles, members: active?.length ?? null, ai,
    tools: tools ? { total: tools.length, off: tools.filter((t) => t.workspaceDisabled).length } : null,
    devices: devices ? devices.filter((d) => !d.revokedAt).length : null,
  };
};
