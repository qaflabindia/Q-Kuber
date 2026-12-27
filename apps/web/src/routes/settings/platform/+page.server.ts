/**
 * Platform console (ORG-04): for people bound as platform operators (KUBER_PLATFORM_OPERATORS) — every
 * workspace this deployment holds, its licence and seat use, and setting another workspace's licence
 * with a reason and a fresh passkey. Never financial data, and never the operator's own workspace.
 */
import { error, fail } from "@sveltejs/kit";
import { ApiError, members } from "$lib/server/api";
import { stepUpAt } from "$lib/server/stepup";
import type { Actions, PageServerLoad } from "./$types";

const unreachable = "Q-Kuber's ledger service isn't reachable.";

export const load: PageServerLoad = async ({ locals }) => {
  const s = locals.session!;
  const me = await members(s).me().catch((e) => { throw e instanceof ApiError ? error(e.status, e.message) : error(502, unreachable); });
  if (!me.platformOperator) throw error(403, "This account is not a platform operator of this Q-Kuber deployment.");
  return { workspaces: await members(s).platformWorkspaces(), own: s.tenant };
};

export const actions: Actions = {
  setLicence: async ({ request, locals, cookies }) => {
    const s = locals.session!;
    const f = await request.formData();
    const target = String(f.get("tenant") ?? "");
    const seatsText = String(f.get("seats") ?? "").trim();
    const seats = seatsText === "" ? null : Number(seatsText);
    if (seats !== null && !(Number.isInteger(seats) && seats > 0)) return fail(400, { target, message: "Seats must be a whole number above zero, or blank for no limit." });
    const reason = String(f.get("reason") ?? "").trim();
    if (reason.length < 3) return fail(400, { target, message: "Give the reason (an order or contract reference): it is recorded." });
    try {
      await members({ ...s, stepUpAt: stepUpAt(cookies, s) }).setWorkspaceLicence(target, {
        seats, plan: String(f.get("plan") ?? "").trim() || null, validUntil: String(f.get("validUntil") ?? "").trim() || null,
        graceDays: Number(f.get("graceDays") ?? 0) || 0, reason,
      });
      return { target, ok: true, message: `Licence for ${target} saved.` };
    } catch (e) {
      return fail(e instanceof ApiError ? (e.status >= 500 ? 502 : e.status) : 502, { target, message: e instanceof ApiError ? e.message : unreachable });
    }
  },
};
