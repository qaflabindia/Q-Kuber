/**
 * Group consolidation (FIN-GRP-01..04): the group's register (entities, ownership, intercompany links), its
 * consolidation runs and certified closes, intercompany matching and disputes for a period end. Running the
 * consolidation and certifying the group close are plans on the group's consolidation book: this page prepares them
 * and shows them in a plan card for a person to approve; the core checks every rule (packs, perimeter, run order,
 * maker-checker). A certified close can be recomputed from the same packs to show it reproduces.
 */
import { fail } from "@sveltejs/kit";
import { api, ApiError, groupApi, type GroupDetail, type IcDispute, type Plan } from "$lib/server/api";
import { rupeesToPaise } from "$lib/rupees";
import type { Actions, PageServerLoad } from "./$types";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const problem = (e: unknown, form: string, extra: Record<string, unknown> = {}) =>
  fail(e instanceof ApiError ? (e.status >= 500 ? 502 : e.status) : 502, { form, message: e instanceof ApiError ? e.message : "Q-Kuber's consolidation service isn't reachable.", ...extra });

export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!;
  const groups = await api(s).groups().catch(() => []);
  const groupId = url.searchParams.get("group") ?? groups[0]?.groupId ?? "";
  const q = url.searchParams.get("periodEnd") ?? "";
  const periodEnd = ISO.test(q) ? q : locals.accounting!.to;
  let detail: GroupDetail | null = null, disputes: IcDispute[] = [], error: string | null = null;
  if (groupId) {
    try { [detail, disputes] = await Promise.all([groupApi(s, groupId).detail(), groupApi(s, groupId).disputes().catch(() => [])]); }
    catch (e) { error = e instanceof ApiError ? e.message : "The group could not be loaded."; }
  }
  return { groups, groupId, periodEnd, detail, disputes, error };
};

const planAction = (kind: "consolidate" | "certify" | "icMatches") => async ({ request, locals }: { request: Request; locals: App.Locals }) => {
  const s = locals.session!, f = await request.formData(), groupId = str(f, "groupId"), periodEnd = str(f, "periodEnd");
  if (!ISO.test(periodEnd)) return fail(400, { form: "plan", message: "Choose the period end." });
  try { const plan: Plan = await groupApi(s, groupId)[kind](periodEnd); return { form: "plan", kind, plan }; }
  catch (e) { return problem(e, "plan"); }
};

export const actions: Actions = {
  consolidate: planAction("consolidate"),
  certify: planAction("certify"),
  matches: planAction("icMatches"),
  reproduce: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData(), id = str(f, "snapshotId");
    try {
      const r = await groupApi(s, str(f, "groupId")).reproduce(id);
      return { form: "close", snapshotId: id, ok: r.matches, message: r.matches ? `Version ${r.version} reproduces exactly from its packs, register and rules.` : `Version ${r.version} does not reproduce: stored ${r.storedHash.slice(0, 12)}…, recomputed ${r.recomputedHash.slice(0, 12)}…` };
    } catch (e) { return problem(e, "close", { snapshotId: id }); }
  },
  dispute: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    const itemKey = str(f, "itemKey"), periodEnd = str(f, "periodEnd"), reason = str(f, "reason");
    if (!itemKey || !ISO.test(periodEnd) || reason.length < 3) return fail(400, { form: "dispute", message: "Give the intercompany item, the period end and the reason." });
    try { await groupApi(s, str(f, "groupId")).openDispute({ itemKey, periodEnd, reason }); return { form: "dispute", ok: true, message: "Dispute opened. Each side's approver records the amount they agree." }; }
    catch (e) { return problem(e, "dispute"); }
  },
  position: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData(), id = str(f, "disputeId");
    const agreed = rupeesToPaise(str(f, "agreed"));
    if (agreed === null || agreed.startsWith("-")) return fail(400, { form: "position", disputeId: id, message: "Give the amount your side agrees, in rupees." });
    if (str(f, "note").length < 3) return fail(400, { form: "position", disputeId: id, message: "Say what the agreed amount rests on." });
    try { await groupApi(s, str(f, "groupId")).position(id, { entityId: str(f, "entityId"), agreedPaise: agreed, note: str(f, "note") }); return { form: "position", disputeId: id, ok: true, message: "Position recorded." }; }
    catch (e) { return problem(e, "position", { disputeId: id }); }
  },
};
