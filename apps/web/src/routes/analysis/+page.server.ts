import { fail } from "@sveltejs/kit";
import { planningApi, type BridgeRunView, type RebuildView } from "$lib/server/api";
import { paise, problem } from "$lib/server/subledger-page";
import type { Actions, PageServerLoad } from "./$types";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const rows = (text: string) => text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => l.split(/\s*[\t;]\s*|,\s+/));   // tab, semicolon, or comma and a space ("20,000" stays one amount)

/** FIN-PLAN-04 forecasts built from drivers and overlays, and their accuracy; FIN-COST-02 variance bridges. */
export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!, acc = locals.accounting!, api = planningApi(s, s.book!);
  const asOf = ISO.test(url.searchParams.get("asOf") ?? "") ? url.searchParams.get("asOf")! : acc.today;
  const [analysis, accuracy] = await Promise.all([api.analysis().catch(() => null), api.accuracy(asOf).catch(() => null)]);
  const d = new Date(`${acc.from}T00:00:00Z`); d.setUTCFullYear(d.getUTCFullYear() + 1); d.setUTCDate(d.getUTCDate() - 1);
  return { asOf, analysis, accuracy, today: acc.today, from: acc.from, fyTo: d.toISOString().slice(0, 10) };
};

export const actions: Actions = {
  build: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try {
      const drivers = rows(str(f, "drivers")).map(([accountId = "", method = "run_rate", lookback = "3", growth = "0", amount = ""]) => ({ accountId, method, lookbackMonths: Number(lookback) || 3,
        growthPct: growth || "0", amount: method === "fixed" ? (paise(amount) ?? "0") : "0", owner: str(f, "owner") }));
      const overlays = rows(str(f, "overlays")).map(([accountId = "", month = "", amount = "", ...reason]) => ({ accountId, month, amount: paise(amount, true) ?? "0", reason: reason.join(", "), owner: str(f, "owner") }));
      const v = await planningApi(s, s.book!).buildForecast({ name: str(f, "name"), fiscalYearFrom: str(f, "fyFrom"), fiscalYearTo: str(f, "fyTo"), asOf: str(f, "asOf"), assumptions: str(f, "assumptions") || null, drivers, overlays });
      return { done: `Forecast built (${v.versionId}). Submit it on Budgets for approval.` };
    } catch (e) { return problem(e, "Could not build the forecast."); }
  },
  rebuild: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { return { rebuild: await planningApi(s, s.book!).rebuild(str(f, "versionId")) as RebuildView }; }
    catch (e) { return problem(e, "Could not rebuild the forecast."); }
  },
  exclude: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await planningApi(s, s.book!).exclusion({ accountId: str(f, "accountId"), month: str(f, "month") || null, reason: str(f, "reason"), active: str(f, "active") !== "no" }); return { done: "Exclusion saved; it is disclosed with the accuracy." }; }
    catch (e) { return problem(e, "Could not save the exclusion."); }
  },
  model: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try {
      const lines = rows(str(f, "lines")).map(([lineId = "", label = "", kind = "revenue", accounts = "", family = "", unit = "", inputUnit = ""]) => ({ lineId, label, kind: kind === "cost" ? "cost" : "revenue",
        accounts: accounts.split(/\s+/).filter(Boolean), family: family || null, unit: unit || null, inputUnit: inputUnit || null }));
      const m = await planningApi(s, s.book!).bridgeModel({ name: str(f, "name"), lines });
      return { done: `Bridge model ${m.modelId} saved; someone else approves it before it runs.` };
    } catch (e) { return problem(e, "Could not save the model."); }
  },
  decide: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await planningApi(s, s.book!).decideBridgeModel(str(f, "modelId"), str(f, "approved") === "yes", str(f, "note")); return { done: "Decision recorded." }; }
    catch (e) { return problem(e, "Could not record the decision."); }
  },
  run: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    if (!ISO.test(str(f, "from")) || !ISO.test(str(f, "to"))) return fail(400, { code: "bad_period", message: "Choose the period." });
    try {
      const quantities = rows(str(f, "quantities")).map(([lineId = "", budgetQty = "", actualQty = "", budgetInput = "", actualInput = ""]) => ({ lineId, budgetQty: budgetQty || null, actualQty: actualQty || null,
        budgetInput: budgetInput || null, actualInput: actualInput || null }));
      return { run: await planningApi(s, s.book!).runBridge({ modelId: str(f, "modelId"), versionId: str(f, "versionId"), from: str(f, "from"), to: str(f, "to"), quantities }) as BridgeRunView };
    } catch (e) { return problem(e, "Could not run the bridge."); }
  },
  explain: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { return { run: await planningApi(s, s.book!).explain(str(f, "runId"), { component: str(f, "component"), lineId: str(f, "lineId") || null, text: str(f, "text"), evidence: str(f, "evidence") || null }) as BridgeRunView }; }
    catch (e) { return problem(e, "Could not record the explanation."); }
  },
};
