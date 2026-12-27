/**
 * Approval authority (FIN-MDM-04, POL-002): who may approve, up to how much, in which book; temporary
 * delegations of that authority; and related-party conflicts that stop a person approving for a party.
 *
 * The core decides everything: authority.manage for the matrix and limits, holding plan.approve to
 * delegate (never beyond the grantor's own limit), conflicts.manage to flag or clear a conflict. Changing
 * a limit, switching the matrix and delegating are authority changes and need a fresh passkey step-up.
 * This page shows what the signed-in person may do and turns rupees into whole paise; it never decides.
 */
import { error, fail } from "@sveltejs/kit";
import { api, ApiError, members } from "$lib/server/api";
import { stepUpAt } from "$lib/server/stepup";
import { rupeesToPaise } from "$lib/rupees";
import type { Actions, PageServerLoad } from "./$types";

const ACTIONS = ["plan.approve", "plan.approve.period"] as const;
const BAND_ROLES = ["superuser", "controller", "treasurer", "approver"] as const;
const PRINCIPAL = /^[a-z_]+:[\w.@-]+$/;

export const load: PageServerLoad = async ({ locals }) => {
  const s = locals.session!;
  const me = await members(s).me().catch((e) => { throw e instanceof ApiError ? error(e.status, e.message) : error(502, "Q-Kuber's ledger service isn't reachable."); });
  const perms = new Set(me.permissions);
  if (!perms.has("members.read") && !perms.has("plan.approve")) throw error(403, "Your role does not include seeing approval authority.");
  const canSee = perms.has("members.read");
  const [matrix, delegations, conflicts, people, books, parties, separation] = await Promise.all([
    canSee ? api(s).authority().catch(() => null) : Promise.resolve(null),
    api(s).delegations().catch(() => []),
    canSee ? api(s).conflicts().catch(() => []) : Promise.resolve([]),
    canSee ? members(s).list().catch(() => []) : Promise.resolve([]),
    api(s).books().catch(() => []),
    perms.has("conflicts.manage") ? api(s).parties().catch(() => []) : Promise.resolve([]),
    canSee ? members(s).separation().catch(() => null) : Promise.resolve(null),
  ]);
  return {
    principal: s.principal,
    matrix, delegations, conflicts, books, parties,
    /** The passkey-confirmation threshold set under Members & access (a different control from the limits here). */
    passkeyFromPaise: separation?.sodLimitPaise ?? null,
    people: people.filter((p) => p.status === "active" && !["customer", "supplier", "investor", "guest", "agent", "agent_checker"].includes(p.role)),
    canManage: perms.has("authority.manage"),
    canDelegate: perms.has("plan.approve") || perms.has("plan.approve.period"),
    canConflicts: perms.has("conflicts.manage"),
    actions: ACTIONS, bandRoles: BAND_ROLES,
  };
};

const problem = (e: unknown, form: string) => {
  const message = e instanceof ApiError ? e.message : "Q-Kuber's ledger service isn't reachable.";
  return fail(e instanceof ApiError ? (e.status >= 500 ? 502 : e.status) : 502, { form, message, stepUp: e instanceof ApiError && e.code === "step_up_required" });
};
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();

export const actions: Actions = {
  matrix: async ({ request, locals, cookies }) => {
    const s = locals.session!;
    const enabled = str(await request.formData(), "enabled") === "true";
    try {
      await api({ ...s, stepUpAt: stepUpAt(cookies, s) }).setAuthorityEnabled(enabled);
      return { form: "matrix", ok: true, message: enabled ? "Amount limits now apply to every approval." : "Amount limits are off: roles alone decide who approves." };
    } catch (e) { return problem(e, "matrix"); }
  },

  band: async ({ request, locals, cookies }) => {
    const s = locals.session!;
    const f = await request.formData();
    const action = str(f, "action"), role = str(f, "role"), book = str(f, "book") || null, raw = str(f, "limit");
    if (!(ACTIONS as readonly string[]).includes(action)) return fail(400, { form: "band", message: "Choose what the limit applies to." });
    if (!(BAND_ROLES as readonly string[]).includes(role)) return fail(400, { form: "band", message: "Choose a role." });
    const maxPaise = raw === "" ? null : rupeesToPaise(raw);
    if (raw !== "" && maxPaise === null) return fail(400, { form: "band", message: "Give the limit in rupees, for example 2,00,000. Leave it empty for no limit." });
    try {
      const withStepUp = api({ ...s, stepUpAt: stepUpAt(cookies, s) });
      const m = await withStepUp.setBand({ action, book, role, maxPaise });
      // A limit saved while limits are off binds nobody: switch them on together with it when asked (same passkey confirmation).
      if (!m.enabled && str(f, "enable") === "on") {
        await withStepUp.setAuthorityEnabled(true);
        return { form: "band", ok: true, message: "Limit saved and limits are now on: every approval is measured against it. Approvals already given above it are checked again before they run." };
      }
      return { form: "band", ok: true, message: m.enabled
        ? "Limit saved. Approvals already given above it are checked again before they run."
        : "Limit saved, but limits are off, so it does not apply yet. Switch limits on above." };
    } catch (e) { return problem(e, "band"); }
  },

  delegate: async ({ request, locals, cookies }) => {
    const s = locals.session!;
    const f = await request.formData();
    const grantee = str(f, "grantee"), action = str(f, "action"), book = str(f, "book"), validTo = str(f, "validTo"), validFrom = str(f, "validFrom");
    if (!PRINCIPAL.test(grantee)) return fail(400, { form: "delegate", message: "Choose who receives the authority." });
    if (grantee === s.principal) return fail(400, { form: "delegate", message: "You cannot delegate to yourself." });
    if (!(ACTIONS as readonly string[]).includes(action)) return fail(400, { form: "delegate", message: "Choose what you are delegating." });
    const maxPaise = rupeesToPaise(str(f, "limit"));
    if (!maxPaise || maxPaise === "0") return fail(400, { form: "delegate", message: "Give the most they may approve, in rupees." });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(validTo)) return fail(400, { form: "delegate", message: "Give the last day the delegation is in force." });
    if (validFrom && !/^\d{4}-\d{2}-\d{2}$/.test(validFrom)) return fail(400, { form: "delegate", message: "Give the first day as a date." });
    try {
      // The delegation runs to the end of its last day (UTC), from the start of its first.
      await api({ ...s, stepUpAt: stepUpAt(cookies, s) }).delegate({ grantee, action, books: book ? [book] : null, maxPaise,
        ...(validFrom ? { validFrom: `${validFrom}T00:00:00Z` } : {}), validTo: `${validTo}T23:59:59Z` });
      return { form: "delegate", ok: true, message: "Delegation recorded. It ends on its own on the last day." };
    } catch (e) { return problem(e, "delegate"); }
  },

  revoke: async ({ request, locals }) => {
    const s = locals.session!;
    const f = await request.formData();
    const id = str(f, "id"), reason = str(f, "reason");
    if (reason.length < 3) return fail(400, { form: "revoke", id, message: "Give the reason for revoking." });
    try {
      await api(s).revokeDelegation(id, reason);
      return { form: "revoke", ok: true, message: "Delegation revoked. Approvals that relied on it are checked again before they run." };
    } catch (e) { return problem(e, "revoke"); }
  },

  flag: async ({ request, locals }) => {
    const s = locals.session!;
    const f = await request.formData();
    const principal = str(f, "principal"), partyId = str(f, "partyId"), note = str(f, "note");
    if (!PRINCIPAL.test(principal)) return fail(400, { form: "flag", message: "Choose the person." });
    if (!partyId) return fail(400, { form: "flag", message: "Choose the party." });
    if (note.length < 3) return fail(400, { form: "flag", message: "Say how they are related." });
    try {
      await api(s).flagConflict({ principal, partyId, note });
      return { form: "flag", ok: true, message: "Conflict recorded. That person can no longer approve anything for that party." };
    } catch (e) { return problem(e, "flag"); }
  },

  clear: async ({ request, locals }) => {
    const s = locals.session!;
    const f = await request.formData();
    const principal = str(f, "principal"), partyId = str(f, "partyId"), note = str(f, "note");
    if (note.length < 3) return fail(400, { form: "clear", key: `${principal}|${partyId}`, message: "Say why the conflict no longer applies." });
    try {
      await api(s).clearConflict({ principal, partyId, note });
      return { form: "clear", ok: true, message: "Conflict cleared." };
    } catch (e) { return problem(e, "clear"); }
  },
};
