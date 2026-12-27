import { fail } from "@sveltejs/kit";
import { api, assetsApi } from "$lib/server/api";
import { paise, prepare, problem } from "$lib/server/subledger-page";
import type { Actions, PageServerLoad } from "./$types";

const ISO = /^\d{4}-\d{2}-\d{2}$/, MONTH = /^\d{4}-\d{2}$/;
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const rupees = (p: string) => (Number(BigInt(p)) / 100).toFixed(2);

/** FIN-FA-01/02: the fixed asset register, its tie to the ledger and movement schedule; asset operations as plans. */
export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!, a = assetsApi(s, s.book!);
  const asked = url.searchParams.get("asOf") ?? "";
  const asOf = ISO.test(asked) ? asked : locals.accounting!.to;
  const from = locals.accounting!.from;
  // FIN-FA-03: the Income-tax year (April to March) shown; the one the as-of date falls in unless chosen.
  const ty = Number(url.searchParams.get("taxYear")), taxYear = Number.isInteger(ty) && ty > 1990 ? ty : Number(asOf.slice(5, 7)) >= 4 ? Number(asOf.slice(0, 4)) : Number(asOf.slice(0, 4)) - 1;
  const [view, movement, accounts, tax] = await Promise.all([a.view(asOf).catch(() => null), a.movement(from <= asOf ? from : asOf, asOf).catch(() => null), api(s).accounts(s.book!).catch(() => []),
    a.tax(taxYear).catch(() => null)]);
  const banks = accounts.filter((x) => x.nature === "asset" && x.is_cash_like).map((x) => ({ id: x.account_id, name: x.name }));
  const costAccounts = accounts.filter((x) => x.taxonomy_tag === "BS.ppe").map((x) => ({ id: x.account_id, name: x.name }));
  return { asOf, from, view, movement, banks, costAccounts, tax, taxYear, today: locals.accounting!.today, period: asOf.slice(0, 7) };
};

export const actions: Actions = {
  register: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    const residual = str(f, "residual") ? paise(f.get("residual")) : "0";
    const life = Number(str(f, "life"));
    if (residual === null || !Number.isInteger(life) || life <= 0) return fail(400, { code: "bad_request", message: "Give the useful life in whole months and the residual value in rupees." });
    try {
      const a = await assetsApi(s, s.book!).register({ name: str(f, "name"), assetClass: str(f, "assetClass"), parentId: str(f, "parentId") || null, custodian: str(f, "custodian") || null,
        location: str(f, "location") || null, capexRef: str(f, "capexRef") || null, costAccount: str(f, "costAccount") || "PPE", method: str(f, "method") === "wdv" ? "wdv" : "slm",
        usefulLifeMonths: life, residualValue: rupees(residual), ...(str(f, "wdvRate") ? { wdvRatePercent: Number(str(f, "wdvRate")) } : {}) });
      return { done: `Registered ${a.name}. Post its costs with the dimension asset = ${a.assetId}, then capitalise it when it is available for use.` };
    } catch (e) { return problem(e, "Could not register the asset."); }
  },
  transfer: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await assetsApi(s, s.book!).transfer(str(f, "assetId"), { on: str(f, "on"), custodian: str(f, "custodian") || null, location: str(f, "location") || null, reason: str(f, "reason") }); return { done: "Transfer recorded." }; }
    catch (e) { return problem(e, "Could not record the transfer."); }
  },
  capitalise: async ({ request, locals }) => {
    const f = await request.formData();
    return prepare(locals, "capitalise_asset", { assetId: str(f, "assetId"), availableOn: str(f, "availableOn"), evidence: str(f, "evidence") });
  },
  depreciate: async ({ request, locals }) => {
    const f = await request.formData();
    if (!MONTH.test(str(f, "period"))) return fail(400, { code: "bad_request", message: "Choose the month to depreciate to." });
    return prepare(locals, "run_depreciation", { period: str(f, "period") });
  },
  impair: async ({ request, locals }) => {
    const f = await request.formData(), amount = paise(f.get("amount"));
    if (!amount) return fail(400, { code: "bad_amount", message: "Enter the amount in rupees." });
    return prepare(locals, "impair_asset", { assetId: str(f, "assetId"), amount: rupees(amount), date: str(f, "date") || undefined, reversal: str(f, "reversal") === "yes", reason: str(f, "reason") });
  },
  estimate: async ({ request, locals }) => {
    const f = await request.formData();
    const residual = str(f, "residual") ? paise(f.get("residual")) : undefined;
    if (residual === null) return fail(400, { code: "bad_amount", message: "Enter the residual value in rupees, or leave it empty to keep it." });
    return prepare(locals, "change_asset_estimate", { assetId: str(f, "assetId"), effectiveFrom: str(f, "effectiveFrom"), remainingLifeMonths: Number(str(f, "remaining")),
      ...(residual ? { residualValue: rupees(residual) } : {}), ...(str(f, "method") ? { method: str(f, "method") } : {}), reason: str(f, "reason") });
  },
  defineBlock: async ({ request, locals }) => {
    const f = await request.formData();
    const opening = str(f, "openingWdv") ? paise(f.get("openingWdv")) : "0";
    if (opening === null) return fail(400, { code: "bad_amount", message: "Enter the written down value brought in, in rupees." });
    return prepare(locals, "define_tax_block", { ...(str(f, "blockId") ? { blockId: str(f, "blockId") } : {}), name: str(f, "name"), fromYear: Number(str(f, "fromYear")), ratePercent: Number(str(f, "rate")),
      ...(str(f, "additional") ? { additionalRatePercent: Number(str(f, "additional")) } : {}), ...(str(f, "blockId") ? {} : { openingWdv: rupees(opening) }), source: str(f, "source") });
  },
  assignBlock: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    const taxCost = str(f, "taxCost") ? paise(f.get("taxCost")) : null;
    if (str(f, "taxCost") && taxCost === null) return fail(400, { code: "bad_amount", message: "Enter the tax cost in rupees, or leave it empty to use the book cost." });
    try {
      await assetsApi(s, s.book!).assignBlock(str(f, "assetId"), { blockId: str(f, "blockId"), taxCost: taxCost === null ? null : rupees(taxCost), additionalEligible: str(f, "eligible") === "yes", reason: str(f, "reason") });
      return { done: "The asset is in the block." };
    } catch (e) { return problem(e, "Could not put the asset in the block."); }
  },
  closeTaxYear: async ({ request, locals }) => {
    const f = await request.formData();
    return prepare(locals, "close_tax_year", { year: Number(str(f, "year")) });
  },
  deferredTax: async ({ request, locals }) => {
    const f = await request.formData();
    return prepare(locals, "provide_deferred_tax", { year: Number(str(f, "year")), ratePercent: Number(str(f, "rate")), rateSource: str(f, "rateSource"),
      ...(str(f, "recoverability") ? { recoverability: str(f, "recoverability") } : {}) });
  },
  dispose: async ({ request, locals }) => {
    const f = await request.formData();
    const proceeds = str(f, "proceeds") ? paise(f.get("proceeds")) : "0";
    if (proceeds === null) return fail(400, { code: "bad_amount", message: "Enter the proceeds in rupees (0 for scrapping)." });
    return prepare(locals, "dispose_asset", { assetId: str(f, "assetId"), date: str(f, "date") || undefined, proceeds: rupees(proceeds), proceedsAccount: str(f, "proceedsAccount") || "BANK",
      portionPercent: Number(str(f, "portion") || "100"), reason: str(f, "reason") });
  },
};
