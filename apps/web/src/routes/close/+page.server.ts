import { fail, redirect } from "@sveltejs/kit";
import { api, ApiError, members, type EvidenceRef } from "$lib/server/api";
import type { Actions, PageServerLoad } from "./$types";

/** The previous month end: the period people close next. */
const lastMonthEnd = (today: string) => { const d = new Date(`${today.slice(0, 7)}-01T00:00:00Z`); d.setUTCDate(0); return d.toISOString().slice(0, 10); };
const ISO = /^\d{4}-\d{2}-\d{2}$/;
/** The last day of the month that contains `iso`. */
const monthEnd = (iso: string) => { const d = new Date(`${iso.slice(0, 7)}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1, 0); return d.toISOString().slice(0, 10); };
/** Roles that can own a close task: people who work in the books. Not the agent, an external role, or an auditor (who challenges a control and never operates it). */
const CAN_OWN = new Set(["superuser", "admin", "system_owner", "controller", "treasurer", "staff"]);

/** Period close (FIN-CLS-01..04): checklist, substantiation, completeness, certified closes. Unanswered calls stay "unavailable". */
export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!;
  const a = api(s);
  const overview = await a.closeOverview(s.book!).catch(() => null);
  const asked = url.searchParams.get("period");
  // With no checklist yet, offer the month of the latest posting: the books you are working in, not a month before they began.
  const latest = (await a.journals(s.book!, 1).catch(() => []))[0]?.txn_date;
  const completed=lastMonthEnd(locals.accounting!.today);
  const chosen=locals.accounting!.to;
  const suggested=chosen===monthEnd(chosen)&&chosen<=locals.accounting!.today?chosen:latest&&monthEnd(latest)<=completed?monthEnd(latest):completed;
  const period = asked && ISO.test(asked) ? asked : overview?.checklists.at(-1)?.periodEnd ?? suggested;
  const status = await a.closeStatus(s.book!, period).catch(() => null);
  const owners = (await members(s).list().catch(() => [])).filter((m) => m.status === "active" && CAN_OWN.has(m.role) && (m.books === null || m.books.includes(s.book!)))
    .map((m) => ({ principal: m.principal, name: m.displayName, role: m.role }));
  return { period, overview, status, me: s.principal, owners };
};

const problem = (e: unknown, fallback: string) => ({ code: e instanceof ApiError ? e.code : "error", message: e instanceof Error ? e.message : fallback });

export const actions: Actions = {
  /** FIN-CLS-01: create the checklist of a period from the template, every task owned by the chosen person. */
  create: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    const periodEnd = String(f.get("periodEnd") ?? ""), owner = String(f.get("owner") ?? "");
    if (!ISO.test(periodEnd)) return fail(400, { code: "bad_date", message: "Choose the last day of the period." });
    if (!owner) return fail(400, { code: "owner_required", message: "Choose who owns the close tasks." });
    try { await api(s).closeCreateChecklist(s.book!, { periodEnd, defaultOwner: owner }); }
    catch (e) { return fail(e instanceof ApiError && e.status === 403 ? 403 : 409, problem(e, "Could not create the checklist.")); }
    throw redirect(303, `/close?period=${periodEnd}`);
  },
  certify: async ({ request, locals }) => {
    const s = locals.session!, period = String((await request.formData()).get("period") ?? "");
    try { return { plan: await api(s).closeCertify(s.book!, period) }; } catch (e) { return fail(409, problem(e, "Could not prepare the certification.")); }
  },
  reopen: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    const reason = String(f.get("reason") ?? "").trim();
    if (reason.length < 10) return fail(400, { code: "reason_required", message: "Say why the period is reopened (at least 10 characters)." });
    try { return { plan: await api(s).closeReopen(s.book!, String(f.get("period")), reason) }; } catch (e) { return fail(409, problem(e, "Could not prepare the reopen.")); }
  },
  complete: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    const evidence: EvidenceRef[] = [{ kind: String(f.get("kind")) as EvidenceRef["kind"], id: String(f.get("ref") ?? "").trim(), hash: String(f.get("hash") ?? "").trim() }];
    try { return { plan: await api(s).closeComplete(s.book!, String(f.get("period")), String(f.get("taskId")), evidence) }; }
    catch (e) { return fail(409, problem(e, "Could not prepare the task completion.")); }
  },
  substantiate: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    const sourceBalance = String(f.get("sourceBalance") ?? "").trim(), ref = String(f.get("ref") ?? "").trim(), hash = String(f.get("hash") ?? "").trim();
    const kind = String(f.get("kind") ?? "document") as EvidenceRef["kind"];
    try {
      return { plan: await api(s).closeSubstantiate(s.book!, String(f.get("period")), String(f.get("accountId")),
        { ...(sourceBalance ? { sourceBalance } : {}), ...(ref && hash ? { evidence: [{ kind, id: ref, hash }] } : {}) }) };
    } catch (e) { return fail(409, problem(e, "Could not prepare the substantiation.")); }
  },
};
