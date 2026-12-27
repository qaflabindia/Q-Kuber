/**
 * Admin settings: the workspace's own model provider and message service (ORG-08/09: provider,
 * models and keys per workspace, never one app-level key; saved through ./integrations with a
 * passkey step-up), which features may use the model and the processing approval, and every paired
 * device (Phase 3). All settings.manage — non-financial workspace settings, not authority.
 */
import { error, fail } from "@sveltejs/kit";
import { ApiError, members, type AdminSettings } from "$lib/server/api";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals }) => {
  const s = locals.session!;
  const me = await members(s).me().catch((e) => { throw e instanceof ApiError ? error(e.status, e.message) : error(502, "Q-Kuber's ledger service isn't reachable."); });
  if (!me.permissions.includes("settings.manage")) throw error(403, "Your role does not include admin settings.");
  const canSeeDevices = me.permissions.includes("members.read");
  const [admin, devices, integrations, recovery, keyStore, snapshots] = await Promise.all([
    members(s).adminSettings(),
    canSeeDevices ? members(s).devices().catch(() => []) : Promise.resolve([]),
    members(s).integrations(),
    members(s).recoveryEmail().catch(() => null),
    members(s).keyStore().catch(() => ({ keys: [], known: [] })),
    members(s).snapshots().catch(() => ({ snapshots: [], limits: { maxBytes: 0, chunkBytes: 0 } })),
  ]);
  return { admin, integrations, recovery, keyStore, snapshots, defaultBook: s.book, me: { principal: me.principal, role: me.role }, canManageMembers: me.permissions.includes("members.manage"), canSeeDevices, devices };
};

const problem = (action: string, e: unknown, extra: Record<string, unknown> = {}) =>
  fail(e instanceof ApiError ? (e.status >= 500 ? 502 : e.status) : 502, { action, ...extra,
    message: e instanceof ApiError ? e.message : "Q-Kuber's ledger service isn't reachable." });

export const actions: Actions = {
  updateAi: async ({ request, locals }) => {
    const s = locals.session!;
    const f = await request.formData();
    const location = String(f.get("location") ?? "").trim();
    const approve = f.get("approveProcessing") === "on";
    if (approve && !location.split(",").map((x) => x.trim()).filter(Boolean).every((x) => /^[a-z]{2}(-[a-z0-9]+){0,3}$/i.test(x)))
      return fail(400, { action: "updateAi", message: "Enter a data location, e.g. “in”, “us”, “us, in” or “ap-south-1”." });
    try {
      const updated: AdminSettings = await members(s).updateAdminSettings({
        llmDocumentsEnabled: f.get("llmDocumentsEnabled") === "on",
        llmClassifyEnabled: f.get("llmClassifyEnabled") === "on",
        allowPostedTransactionEdits: f.get("allowPostedTransactionEdits") === "on",
        approveProcessing: approve ? { location } : f.get("withdrawApproval") === "on" ? null : undefined,
      });
      return { ok: true, action: "updateAi", admin: updated, message: "AI settings saved." };
    } catch (e) { return problem("updateAi", e); }
  },

  /** AGT-37: the agent's two brakes. Empty means the default (no daily limit; 3 rounds). */
  updateAgentLimits: async ({ request, locals }) => {
    const f = await request.formData();
    const num = (k: string) => { const v = String(f.get(k) ?? "").replace(/[,\s_]/g, ""); return v === "" ? null : Number(v); };
    const agentTokensPerDay = num("agentTokensPerDay"), agentStallRounds = num("agentStallRounds");
    if (agentTokensPerDay !== null && !(Number.isInteger(agentTokensPerDay) && agentTokensPerDay >= 10_000 && agentTokensPerDay <= 1_000_000_000))
      return fail(400, { action: "updateAgentLimits", message: "The daily allowance must be a whole number of tokens from 10,000 to 1,000,000,000, or empty for no limit." });
    if (agentStallRounds !== null && !(Number.isInteger(agentStallRounds) && agentStallRounds >= 1 && agentStallRounds <= 20))
      return fail(400, { action: "updateAgentLimits", message: "Rounds without progress must be from 1 to 20, or empty for the default (3)." });
    try {
      const updated = await members(locals.session!).updateAdminSettings({ agentTokensPerDay, agentStallRounds, developmentUsesProvider: f.get("developmentUsesProvider") === "on" });
      return { ok: true, action: "updateAgentLimits", admin: updated, message: "Agent limits saved. They apply to the next model call." };
    } catch (e) { return problem("updateAgentLimits", e); }
  },

  revokeDevice: async ({ request, locals }) => {
    const deviceId = String((await request.formData()).get("deviceId") ?? "");
    try { await members(locals.session!).revokeDevice(deviceId); return { ok: true, action: "revokeDevice", deviceId, message: "Device revoked." }; }
    catch (e) { return problem("revokeDevice", e, { deviceId }); }
  },
};
