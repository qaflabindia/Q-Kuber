/**
 * Periodic access and master-change review (FIN-MDM-05). The core builds the review from the identity audit
 * stream: members removed, people with no sign-in for the dormancy window, role and book-scope changes, and every
 * other identity change. A reviewer (access.review) records a decision with a note on each item; nobody reviews an
 * item about themselves or a change they made (the core refuses it).
 */
import { fail } from "@sveltejs/kit";
import { ApiError, controlsApi, members, type AccessDecision } from "$lib/server/api";
import type { Actions, PageServerLoad } from "./$types";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const DECISIONS: AccessDecision[] = ["appropriate", "revoke", "investigate", "accepted"];

export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!;
  const since = url.searchParams.get("since") ?? "", days = Number(url.searchParams.get("dormantDays") ?? "90");
  const dormantDays = Number.isInteger(days) && days >= 1 && days <= 3650 ? days : 90;
  const [report, me] = await Promise.all([
    controlsApi(s).accessReview({ ...(ISO.test(since) ? { since } : {}), dormantDays }).then((r) => ({ r, e: null }), (e) => ({ r: null, e: e instanceof ApiError ? e.message : "The access review could not be loaded." })),
    members(s).me().catch(() => null),
  ]);
  return { report: report.r, error: report.e, since: ISO.test(since) ? since : "", dormantDays, principal: s.principal, canDecide: !!me?.permissions.includes("access.review") };
};

export const actions: Actions = {
  decide: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    const itemId = String(f.get("itemId") ?? ""), decision = String(f.get("decision") ?? "") as AccessDecision, note = String(f.get("note") ?? "").trim();
    if (!DECISIONS.includes(decision)) return fail(400, { itemId, message: "Choose a decision." });
    if (note.length < 3) return fail(400, { itemId, message: "Say why; the note is kept with the decision." });
    try { await controlsApi(s).dispose(itemId, decision, note.slice(0, 2000)); return { itemId, ok: true, message: "Decision recorded." }; }
    catch (e) { return fail(e instanceof ApiError ? (e.status >= 500 ? 502 : e.status) : 502, { itemId, message: e instanceof ApiError ? e.message : "Q-Kuber's identity service isn't reachable." }); }
  },
};
