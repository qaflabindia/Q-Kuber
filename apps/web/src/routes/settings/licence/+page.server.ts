/**
 * Licence and seats (ORG-03): the licence in force, its state and seat use, the history of every
 * change, and applying a licence key the Q-Kuber provider signed. Reading needs members.read; applying
 * a key needs settings.manage. The core verifies the signature, the workspace and that the key is
 * newer than the licence in force; a workspace cannot raise its own seats.
 */
import { error, fail } from "@sveltejs/kit";
import { ApiError, members } from "$lib/server/api";
import type { Actions, PageServerLoad } from "./$types";

const unreachable = "Q-Kuber's ledger service isn't reachable.";

export const load: PageServerLoad = async ({ locals }) => {
  const m = members(locals.session!);
  const me = await m.me().catch((e) => { throw e instanceof ApiError ? error(e.status, e.message) : error(502, unreachable); });
  if (!me.permissions.includes("members.read")) throw error(403, "Your role does not include the licence.");
  const [licence, history] = await Promise.all([m.licence(), m.licenceHistory().catch(() => [])]);
  return { licence, history, canApply: me.permissions.includes("settings.manage") };
};

const problem = (action: string, e: unknown) =>
  fail(e instanceof ApiError ? (e.status >= 500 ? 502 : e.status) : 502, { action, message: e instanceof ApiError ? e.message : unreachable });

export const actions: Actions = {
  inspect: async ({ request, locals }) => {
    const key = String((await request.formData()).get("key") ?? "").trim();
    if (!key) return fail(400, { action: "inspect", message: "Paste the licence key your Q-Kuber provider sent." });
    try { return { action: "inspect", key, inspection: await members(locals.session!).inspectLicenceKey(key) }; }
    catch (e) { return problem("inspect", e); }
  },
  apply: async ({ request, locals }) => {
    const key = String((await request.formData()).get("key") ?? "").trim();
    if (!key) return fail(400, { action: "apply", message: "Paste the licence key your Q-Kuber provider sent." });
    try { await members(locals.session!).applyLicenceKey(key); return { action: "apply", ok: true, message: "Licence applied." }; }
    catch (e) { return problem("apply", e); }
  },
};
