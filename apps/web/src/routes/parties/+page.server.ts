/**
 * Party master (FIN-MDM-03): the customers and suppliers named on control-account lines (Trade
 * receivables/payables) elsewhere in Q-Kuber — Record, Sales, Purchase, returns. Creation and detail
 * changes go to the core (`party.manage`), which authorizes and records them; this page only hides
 * the create form from a member who couldn't use it.
 *
 * Bank-detail changes (POL-501): a change requested by staff or by the supplier on the portal holds
 * every payment to that party until a checker records how the new account was confirmed out of band
 * (`party.bank.verify`) and someone with `party.bank.release` releases it with a fresh passkey
 * confirmation. The core enforces all of it (maker ≠ checker, no agent, step-up); the page only shows
 * who may act and never sees a full account number.
 */
import { fail } from "@sveltejs/kit";
import { api, ApiError, members, type BankVerifyMethod, type PartyDetail } from "$lib/server/api";
import { stepUpAt } from "$lib/server/stepup";
import type { Actions, PageServerLoad } from "./$types";

const KINDS = ["customer", "vendor", "both"] as const;
const METHODS: readonly BankVerifyMethod[] = ["call_back", "penny_drop", "name_match", "document"];

export const load: PageServerLoad = async ({ locals }) => {
  const s = locals.session!;
  const [parties, me] = await Promise.all([api(s).parties().catch(() => null), members(s).me().catch(() => null)]);
  // Only held parties have an open change; read them a few at a time.
  const held = (parties ?? []).filter((p) => p.hold);
  const changes: { partyId: string; name: string; detail: PartyDetail }[] = [];
  for (let i = 0; i < held.length; i += 10) {
    const batch = await Promise.all(held.slice(i, i + 10).map(async (p) => ({ p, d: await api(s).party(p.partyId).catch(() => null) })));
    for (const { p, d } of batch) if (d?.openChange) changes.push({ partyId: p.partyId, name: p.name, detail: d });
  }
  const perms = me?.permissions ?? [];
  return {
    parties,
    changes,
    principal: s.principal,
    canManage: perms.includes("party.manage"),
    canVerify: perms.includes("party.bank.verify"),
    canRelease: perms.includes("party.bank.release"),
  };
};

const problem = (e: unknown, fallback: string) => {
  const message = e instanceof ApiError ? e.message : fallback;
  return fail(e instanceof ApiError ? (e.status >= 500 ? 502 : e.status) : 502, { message, stepUp: e instanceof ApiError && e.code === "step_up_required" });
};
const ids = (f: FormData) => ({ partyId: String(f.get("partyId") ?? ""), changeId: String(f.get("changeId") ?? "") });

export const actions: Actions = {
  create: async ({ request, locals }) => {
    const s = locals.session!;
    const f = await request.formData();
    const partyId = String(f.get("partyId") ?? "").trim();
    const name = String(f.get("name") ?? "").trim();
    const kind = String(f.get("kind") ?? "");
    if (!/^[A-Za-z0-9_.:@+-]{1,200}$/.test(partyId)) return fail(400, { message: "Party id may only use letters, numbers and . : @ + - _ (no spaces)." });
    if (name.length < 1) return fail(400, { message: "Enter the party's name." });
    if (!(KINDS as readonly string[]).includes(kind)) return fail(400, { message: "Choose customer, vendor, or both." });
    try {
      await api(s).createParty({ partyId, entityId: s.tenant, kind: kind as "customer" | "vendor" | "both", name });
      return { ok: true, message: `${name} (${partyId}) added.` };
    } catch (e) {
      return problem(e, "Q-Kuber's ledger service isn't reachable.");
    }
  },

  verifyBank: async ({ request, locals }) => {
    const s = locals.session!;
    const f = await request.formData();
    const { partyId, changeId } = ids(f);
    const method = String(f.get("method") ?? "") as BankVerifyMethod;
    const reference = String(f.get("reference") ?? "").trim();
    if (!METHODS.includes(method)) return fail(400, { message: "Choose how you confirmed the new details.", changeId });
    if (reference.length < 3) return fail(400, { message: "Say who you spoke to and when, or the reference of the check.", changeId });
    try {
      await api(s).verifyBankChange(partyId, changeId, { method, reference: reference.slice(0, 200) });
      return { ok: true, message: "Verified. Someone with release authority can now release it.", changeId };
    } catch (e) {
      return problem(e, "Q-Kuber's ledger service isn't reachable.");
    }
  },

  releaseBank: async ({ request, locals, cookies }) => {
    const s = locals.session!;
    const { partyId, changeId } = ids(await request.formData());
    try {
      const r = await api({ ...s, stepUpAt: stepUpAt(cookies, s) }).releaseBankChange(partyId, changeId);
      return { ok: true, message: r.hold ? "Released." : "Released. Payments to this party are no longer held.", changeId };
    } catch (e) {
      return problem(e, "Q-Kuber's ledger service isn't reachable.");
    }
  },

  rejectBank: async ({ request, locals }) => {
    const s = locals.session!;
    const f = await request.formData();
    const { partyId, changeId } = ids(f);
    const reason = String(f.get("reason") ?? "").trim();
    if (reason.length < 3) return fail(400, { message: "Give the reason for rejecting the change.", changeId });
    try {
      await api(s).rejectBankChange(partyId, changeId, reason);
      return { ok: true, message: "Rejected. The account on file stays in force and the hold is lifted.", changeId };
    } catch (e) {
      return problem(e, "Q-Kuber's ledger service isn't reachable.");
    }
  },
};
