/**
 * Agent tools (ORG-06): the governed tool register and this workspace's switches. A System Owner
 * (agent.system) may switch a registered tool off here, with a reason, or back on. The register
 * itself, and what each tool may do, is unchanged: a switch can only narrow it.
 */
import { error, fail } from "@sveltejs/kit";
import { ApiError, members } from "$lib/server/api";
import type { Actions, PageServerLoad } from "./$types";

const unreachable = "Q-Kuber's ledger service isn't reachable.";

export const load: PageServerLoad = async ({ locals }) => {
  const m = members(locals.session!);
  const me = await m.me().catch((e) => { throw e instanceof ApiError ? error(e.status, e.message) : error(502, unreachable); });
  if (!me.permissions.includes("agent.system")) throw error(403, "Agent tools are managed by the System Owner.");
  return { tools: await m.tools() };
};

export const actions: Actions = {
  toggle: async ({ request, locals }) => {
    const f = await request.formData();
    const tool = String(f.get("tool") ?? ""), disabled = f.get("disabled") === "true";
    const reason = String(f.get("reason") ?? "").trim() || null;
    if (disabled && !reason) return fail(400, { tool, message: "Say why the tool is switched off: the reason is recorded." });
    try { await members(locals.session!).setToolSwitch(tool, disabled, reason); return { tool, ok: true, message: `${tool} switched ${disabled ? "off" : "on"} for this workspace.` }; }
    catch (e) { return fail(e instanceof ApiError ? (e.status >= 500 ? 502 : e.status) : 502, { tool, message: e instanceof ApiError ? e.message : unreachable }); }
  },
};
