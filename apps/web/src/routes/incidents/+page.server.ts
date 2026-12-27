/**
 * Financial incident register (FIN-OPS-02). One record per incident that may have cost money or duplicated postings:
 * the books and periods it touches, the possible loss, whether postings may be duplicated, an owner, containment,
 * the correcting journals and closure. Closing needs the reference of the reconciliation that shows the books are
 * right again, and is done by someone other than the owner (the core refuses otherwise).
 */
import { fail } from "@sveltejs/kit";
import { ApiError, controlsApi, members } from "$lib/server/api";
import { rupeesToPaise } from "$lib/rupees";
import type { Actions, PageServerLoad } from "./$types";

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const list = (raw: string) => raw.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
const STATUSES = ["unclosed", "open", "contained", "closed"] as const;
const problem = (e: unknown, form: string, extra: Record<string, unknown> = {}) =>
  fail(e instanceof ApiError ? (e.status >= 500 ? 502 : e.status) : 502, { form, message: e instanceof ApiError ? e.message : "Q-Kuber's operations service isn't reachable.", ...extra });

export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!;
  const q = url.searchParams.get("status") ?? "unclosed";
  const status = (STATUSES as readonly string[]).includes(q) ? q : "unclosed";
  const [incidents, me] = await Promise.all([
    controlsApi(s).incidents(status === "all" ? undefined : status).then((r) => ({ r, e: null }), (e) => ({ r: null, e: e instanceof ApiError ? e.message : "The incident register could not be loaded." })),
    members(s).me().catch(() => null),
  ]);
  return { incidents: incidents.r ?? [], error: incidents.e, status, book: s.book, principal: s.principal, canManage: !!me?.permissions.includes("incident.manage") };
};

export const actions: Actions = {
  open: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    const keep = Object.fromEntries([...f.entries()].map(([k, v]) => [k, String(v)]));
    const bad = (message: string) => fail(400, { form: "open", message, values: keep });
    const title = str(f, "title"), description = str(f, "description"), books = list(str(f, "books")), periods = list(str(f, "periods"));
    const loss = rupeesToPaise(str(f, "loss") || "0");
    if (title.length < 3) return bad("Give the incident a title.");
    if (description.length < 3) return bad("Describe what happened.");
    if (!books.length) return bad("Name at least one affected book.");
    if (!periods.length) return bad("Name at least one affected period (for example 2026-11 or FY2026-27).");
    if (loss === null || loss.startsWith("-")) return bad("Give the possible loss in rupees (0 if none).");
    try {
      const i = await controlsApi(s).openIncident({ title, description, books, periods, possibleLossPaise: loss, duplication: f.get("duplication") === "on", ...(str(f, "owner") ? { owner: str(f, "owner") } : {}) });
      return { form: "open", ok: true, message: `Incident recorded; ${i.owner} owns it.` };
    } catch (e) { return problem(e, "open", { values: keep }); }
  },
  update: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData(), id = str(f, "incidentId");
    const body = { ...(str(f, "containment") ? { containment: str(f, "containment") } : {}), ...(str(f, "corrections") ? { corrections: list(str(f, "corrections")) } : {}),
      ...(str(f, "owner") ? { owner: str(f, "owner") } : {}), ...(str(f, "note") ? { note: str(f, "note") } : {}) };
    if (!Object.keys(body).length) return fail(400, { form: "row", incidentId: id, message: "Add containment, correcting journals, a new owner or a note." });
    try { await controlsApi(s).updateIncident(id, body); return { form: "row", incidentId: id, ok: true, message: "Updated." }; }
    catch (e) { return problem(e, "row", { incidentId: id }); }
  },
  close: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData(), id = str(f, "incidentId"), ref = str(f, "reconciliationRef");
    if (!ref) return fail(400, { form: "row", incidentId: id, message: "Give the reconciliation that shows the books are right again." });
    try { await controlsApi(s).closeIncident(id, { reconciliationRef: ref, ...(str(f, "note") ? { note: str(f, "note") } : {}) }); return { form: "row", incidentId: id, ok: true, message: "Closed." }; }
    catch (e) { return problem(e, "row", { incidentId: id }); }
  },
};
