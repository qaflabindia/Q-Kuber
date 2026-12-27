import { fail } from "@sveltejs/kit";
import { planningApi } from "$lib/server/api";
import { problem } from "$lib/server/subledger-page";
import type { Actions, PageServerLoad } from "./$types";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const done = (message: string) => ({ done: message });
const monthStart = (d: string) => `${d.slice(0, 7)}-01`;
const monthEnd = (d: string) => new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)), 0)).toISOString().slice(0, 10);

/** FIN-RPT-03: the management pack for a period, every figure labelled by nature and traced to its source. */
export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!, q = (k: string) => url.searchParams.get(k) ?? "";
  const from = ISO.test(q("from")) ? q("from") : monthStart(locals.accounting!.today), to = ISO.test(q("to")) ? q("to") : monthEnd(locals.accounting!.today);
  let pack = null, error = null;
  try { pack = await planningApi(s, s.book!).pack(from, to); } catch (e) { error = e instanceof Error ? e.message : "The pack could not be prepared."; }
  return { from, to, pack, error };
};

export const actions: Actions = {
  action: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    if (!ISO.test(str(f, "due"))) return fail(400, { code: "bad_date", message: "Give the date it is due." });
    try {
      await planningApi(s, s.book!).action({ ...(str(f, "actionId") ? { actionId: str(f, "actionId") } : {}), title: str(f, "title"), owner: str(f, "owner"), due: str(f, "due"),
        status: str(f, "status") || "open", ref: str(f, "ref") || null, note: str(f, "note") || null });
      return done("Action saved.");
    } catch (e) { return problem(e, "Could not save the action."); }
  },
  covenant: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try {
      await planningApi(s, s.book!).covenant({ name: str(f, "name"), lender: str(f, "lender"), metricId: str(f, "metricId"), comparator: str(f, "comparator") === "lte" ? "lte" : "gte", threshold: str(f, "threshold"), active: true });
      return done("Covenant saved.");
    } catch (e) { return problem(e, "Could not save the covenant."); }
  },
};
