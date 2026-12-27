import { fail } from "@sveltejs/kit";
import { planningApi } from "$lib/server/api";
import { problem } from "$lib/server/subledger-page";
import type { Actions, PageServerLoad } from "./$types";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const done = (message: string) => ({ done: message });
const monthStart = (d: string) => `${d.slice(0, 7)}-01`;
const monthEnd = (d: string) => new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)), 0)).toISOString().slice(0, 10);

/** FIN-COST-01: allocation rules and runs, and contribution and fully allocated margin by segment. */
export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!, p = planningApi(s, s.book!);
  const q = (k: string) => url.searchParams.get(k) ?? "";
  const from = ISO.test(q("from")) ? q("from") : monthStart(locals.accounting!.today), to = ISO.test(q("to")) ? q("to") : monthEnd(locals.accounting!.today);
  const all = await p.allocations().catch(() => null);
  const dimension = q("dimension") || all?.rules[0]?.dimension || "costCentre";
  const profitability = await p.profitability(dimension, from, to).catch(() => null);
  return { from, to, dimension, all, profitability };
};

export const actions: Actions = {
  rule: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    const drivers = str(f, "drivers").split(/[\n,;]+/).map((x) => x.trim()).filter(Boolean).map((x) => { const [segment, quantity] = x.split(/[:=]/).map((y) => y.trim()); return { segment: segment ?? "", quantity: quantity ?? "" }; });
    if (!drivers.length || drivers.some((d) => !d.segment || !/^\d+(\.\d{1,6})?$/.test(d.quantity))) return fail(400, { code: "bad_drivers", message: "Drivers as target:quantity, one per line or comma separated (e.g. SALES:60, OPS:40)." });
    try {
      await planningApi(s, s.book!).rule({ name: str(f, "name"), sequence: Number(str(f, "sequence") || "1"), dimension: str(f, "dimension"), source: str(f, "source") || "UNASSIGNED",
        accounts: str(f, "accounts").split(/[\s,]+/).filter(Boolean), drivers, basis: str(f, "basis"), active: str(f, "active") !== "no" });
      return done("Rule saved.");
    } catch (e) { return problem(e, "Could not save the rule."); }
  },
  run: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await planningApi(s, s.book!).prepareRun(str(f, "dimension"), str(f, "from"), str(f, "to")); return done("Run prepared: someone else approves it."); }
    catch (e) { return problem(e, "Could not prepare the run."); }
  },
  decide: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await planningApi(s, s.book!).decideRun(str(f, "runId"), str(f, "approved") === "yes", str(f, "note")); return done("Run decided."); }
    catch (e) { return problem(e, "Could not record the decision."); }
  },
};
