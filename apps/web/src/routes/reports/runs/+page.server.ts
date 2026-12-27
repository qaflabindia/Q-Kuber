/**
 * Report runs (FIN-RPT-04 manifest, FIN-RPT-10 correction and reissue, FIN-RPT-17 review view).
 *
 * A run freezes the financial statements at a ledger position under one mapping, with a manifest of everything that
 * produced it. Someone other than the preparer reviews it and someone other than the preparer issues it; the core
 * replays it before issue. A run goes stale when journals are posted into its period afterwards; the impact shows the
 * changed figures and the journals behind them, and a reissue (with a reason) supersedes the original once issued.
 * Every rule is checked by the core; this page shows the runs and sends the requests.
 */
import { fail } from "@sveltejs/kit";
import { ApiError, members, reportRunsApi, type ReportRunImpact } from "$lib/server/api";
import type { Actions, PageServerLoad } from "./$types";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const problem = (e: unknown, form: string, extra: Record<string, unknown> = {}) =>
  fail(e instanceof ApiError ? (e.status >= 500 ? 502 : e.status) : 502, { form, message: e instanceof ApiError ? e.message : "Q-Kuber's reporting service isn't reachable.", ...extra });

export const load: PageServerLoad = async ({ locals }) => {
  const s = locals.session!;
  if (!s.book) return { book: null, view: null, error: null, can: { prepare: false, review: false, issue: false }, principal: s.principal, from: "", to: "" };
  const [view, me] = await Promise.all([
    reportRunsApi(s, s.book).view().then((v) => ({ v, e: null }), (e) => ({ v: null, e: e instanceof ApiError ? e.message : "The report runs could not be loaded." })),
    members(s).me().catch(() => null),
  ]);
  const p = new Set(me?.permissions ?? []);
  return { book: s.book, view: view.v, error: view.e, principal: s.principal, from: locals.accounting!.from, to: locals.accounting!.to,
    can: { prepare: p.has("plan.prepare"), review: p.has("plan.approve"), issue: p.has("plan.approve.period") } };
};

export const actions: Actions = {
  prepare: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    const from = str(f, "from"), to = str(f, "to"), purpose = str(f, "purpose") || "management", title = str(f, "title");
    if (!ISO.test(from) || !ISO.test(to)) return fail(400, { form: "prepare", message: "Give the first and last dates of the period." });
    if (to < from) return fail(400, { form: "prepare", message: "The period must not end before it starts." });
    const q: Record<string, string> = { from, to, fresh: "wait" };
    if (f.get("comparative") !== "on") q.comparative = "false";
    try {
      const r = await reportRunsApi(s, s.book!).prepare(q, { purpose, ...(title ? { title } : {}) });
      return { form: "prepare", ok: true, message: `Prepared version ${r.version} at ledger position ${r.sources.ledgerSeq}. Someone else reviews it next.` };
    } catch (e) { return problem(e, "prepare"); }
  },
  review: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData(), id = str(f, "runId");
    try { await reportRunsApi(s, s.book!).review(id, str(f, "note")); return { form: "run", runId: id, ok: true, message: "Reviewed. Someone other than the preparer issues it." }; }
    catch (e) { return problem(e, "run", { runId: id }); }
  },
  issue: async ({ request, locals }) => {
    const s = locals.session!, id = str(await request.formData(), "runId");
    try { await reportRunsApi(s, s.book!).issue(id); return { form: "run", runId: id, ok: true, message: "Issued. The run was replayed from its pinned sources and reproduced exactly." }; }
    catch (e) { return problem(e, "run", { runId: id }); }
  },
  discard: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData(), id = str(f, "runId");
    try { await reportRunsApi(s, s.book!).discard(id, str(f, "note")); return { form: "run", runId: id, ok: true, message: "Discarded." }; }
    catch (e) { return problem(e, "run", { runId: id }); }
  },
  impact: async ({ request, locals }) => {
    const s = locals.session!, id = str(await request.formData(), "runId");
    try { const impact: ReportRunImpact = await reportRunsApi(s, s.book!).impact(id); return { form: "impact", runId: id, impact }; }
    catch (e) { return problem(e, "run", { runId: id }); }
  },
  replay: async ({ request, locals }) => {
    const s = locals.session!, id = str(await request.formData(), "runId");
    try {
      const r = await reportRunsApi(s, s.book!).replay(id);
      return { form: "run", runId: id, ok: r.matches, message: r.matches ? "Replayed: the run reproduces exactly from its pinned ledger position and mapping." : `Does not reproduce: ${r.problem ?? `expected ${r.expected.slice(0, 12)}…, got ${r.reproduced?.slice(0, 12) ?? "nothing"}…`}` };
    } catch (e) { return problem(e, "run", { runId: id }); }
  },
  reissue: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData(), id = str(f, "runId"), reason = str(f, "reason");
    if (reason.length < 10) return fail(400, { form: "run", runId: id, message: "Say why the report is being reissued (at least 10 characters); the reason is printed with it." });
    try { const r = await reportRunsApi(s, s.book!).reissue(id, reason); return { form: "run", runId: r.runId, ok: true, message: `Reissue prepared as version ${r.version}. It replaces the original once reviewed and issued.` }; }
    catch (e) { return problem(e, "run", { runId: id }); }
  },
};
