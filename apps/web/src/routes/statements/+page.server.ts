import { error,fail } from "@sveltejs/kit";
import { api, ApiError, type FrameworkInfo, type KpiReport } from "$lib/server/api";
import { statementsIn } from "$lib/server/fin-report";
import type { Actions, PageServerLoad } from "./$types";

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** FIN-RPT-01/02: mapped statements with comparatives, and the KPI panel. A failed KPI call shows as unavailable, never as zeros. */
export const load: PageServerLoad = async ({ url, locals }) => {
  const s = locals.session!;
  const q:Record<string,string>={from:locals.accounting!.from,to:locals.accounting!.to};
  for(const key of ["compareFrom","compareTo","comparative"]){const value=url.searchParams.get(key);if(value!==null&&value!=="")q[key]=value;}
  if((q.compareFrom&&!q.compareTo)||(q.compareTo&&!q.compareFrom))throw error(400,"Choose both comparative dates.");
  const a = api(s);
  const [x, kpis, fw] = await Promise.all([
    statementsIn(locals, url, q),
    a.kpis(s.book!, q).catch((e: unknown) => ({ error: e instanceof ApiError ? e.message : "KPIs could not be loaded" })),
    a.frameworkInfo(s.book!).catch((): FrameworkInfo | null => null),
  ]);
  const tab = url.searchParams.get("tab") ?? "balanceSheet";
  return { bundle: x.bundle, currency: x.currency, currencies: x.currencies, fxError: x.fxError, kpis: kpis as KpiReport | { error: string }, tab, q, fw };
};

export const actions: Actions = {
  /** FIN-MDM-01: set the book's accounting framework so a statement mapping can serve it. */
  framework: async ({ request, locals }) => {
    const s = locals.session!, framework = String((await request.formData()).get("framework") ?? "").trim();
    if (!framework) return fail(400, { message: "Choose a framework." });
    try { await api(s).setFramework(s.book!, framework, "Set from the Statements page"); return { saved: framework }; }
    catch (e) { return fail(e instanceof ApiError && e.status === 403 ? 403 : 409, { message: e instanceof Error ? e.message : "Could not set the framework." }); }
  },
};
