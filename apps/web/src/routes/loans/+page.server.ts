import { fail } from "@sveltejs/kit";
import { loansApi } from "$lib/server/api";
import { paise, prepare, problem } from "$lib/server/subledger-page";
import type { Actions, PageServerLoad } from "./$types";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const int = (f: FormData, k: string, d: number) => { const n = Number(str(f, k)); return Number.isInteger(n) && n > 0 ? n : d; };
const rupees = (p: string) => (Number(BigInt(p)) / 100).toFixed(2);
const amount = (f: FormData, k = "amount") => { const p = paise(f.get(k)); return p === null || p === "0" ? null : rupees(p); };
const bad = (what = "the amount") => fail(400, { code: "bad_amount", message: `Enter ${what} in rupees.` });
const covenantOf = (f: FormData) => str(f, "cName") ? [{ name: str(f, "cName"), metric: str(f, "cMetric") === "kpi" ? `kpi:${str(f, "cKpi")}` : str(f, "cMetric"), comparator: str(f, "cComparator") === "lte" ? "lte" : "gte",
  threshold: str(f, "cThreshold"), everyMonths: int(f, "cEvery", 3), firstTest: str(f, "cFirst"), cureDays: Number(str(f, "cCure") || 30), owner: str(f, "cOwner"), definition: str(f, "cDefinition") || null }] : [];

/** FIN-CASH-06: lender contracts, drawdowns, interest, repayments, current maturities and covenants. */
export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!, acc = locals.accounting!;
  const q = (k: string) => { const v = url.searchParams.get(k) ?? ""; return ISO.test(v) ? v : null; };
  const to = q("to") ?? acc.today, from = q("from") ?? (acc.from <= to ? acc.from : to);
  const view = await loansApi(s, s.book!).view(from, to).catch(() => null);
  return { from, to, view, today: acc.today };
};

export const actions: Actions = {
  loan: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData(), limit = amount(f, "limit");
    if (!limit) return bad("the sanctioned limit");
    try {
      const l = await loansApi(s, s.book!).setLoan({ lender: str(f, "lender"), kind: str(f, "kind") || "term_loan", reference: str(f, "reference") || null,
        sanctionDate: str(f, "sanctionDate"), maturityDate: str(f, "maturityDate"), limit,
        rate: { type: str(f, "rateType") || "fixed", annual: str(f, "annual"), benchmark: str(f, "benchmark") || null, spread: str(f, "spread") || null },
        dayCount: str(f, "dayCount") || "ACT/365", repayment: { method: str(f, "method") || "emi", instalments: int(f, "instalments", 1), everyMonths: int(f, "everyMonths", 1), firstDue: str(f, "firstDue") },
        security: str(f, "security") || null, covenants: covenantOf(f) });
      return { done: `Loan ${l.loanId} saved.` };
    } catch (e) { return problem(e, "Could not save the loan."); }
  },
  covenant: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData(), api = loansApi(s, s.book!);
    try {
      const t = locals.accounting!.today, v = await api.view(t, t), l = v.loans.find((x) => x.loanId === str(f, "loanId"));
      if (!l) return fail(404, { code: "no_loan", message: "Choose a loan." });
      const { resets: _r, rateNow: _n, rollForward: _f, schedule: _s, scheduleCount: _c, dueWithinYear: _d, lastAccrual: _a, undrawn: _u, testsDue: _t, tests: _x, ...contract } = l;
      await api.setLoan({ ...contract, covenants: [...l.covenants, ...covenantOf(f)] });
      return { done: "Covenant added." };
    } catch (e) { return problem(e, "Could not add the covenant."); }
  },
  rate: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await loansApi(s, s.book!).resetRate(str(f, "loanId"), { from: str(f, "from"), annual: str(f, "annual"), reason: str(f, "reason") }); return { done: "Rate reset recorded." }; }
    catch (e) { return problem(e, "Could not record the reset."); }
  },
  resolve: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await loansApi(s, s.book!).resolve(str(f, "actionId"), str(f, "status") === "waived" ? "waived" : "cured", str(f, "note")); return { done: "Action closed." }; }
    catch (e) { return problem(e, "Could not close the action."); }
  },
  draw: async ({ request, locals }) => {
    const f = await request.formData(), a = amount(f);
    if (!a) return bad();
    return prepare(locals, "draw_loan", { loanId: str(f, "loanId"), amount: a, date: str(f, "date") || undefined, bankAccountId: str(f, "bank") });
  },
  repay: async ({ request, locals }) => {
    const f = await request.formData(), p = amount(f, "principal"), i = amount(f, "interest");
    return prepare(locals, "repay_loan", { loanId: str(f, "loanId"), date: str(f, "date") || undefined, bankAccountId: str(f, "bank"), ...(p ? { principal: p } : {}), ...(i ? { interest: i } : {}) });
  },
  fee: async ({ request, locals }) => {
    const f = await request.formData(), a = amount(f);
    if (!a) return bad();
    return prepare(locals, "pay_loan_fee", { loanId: str(f, "loanId"), amount: a, date: str(f, "date") || undefined, bankAccountId: str(f, "bank"), description: str(f, "description") || "processing fee" });
  },
  accrue: async ({ request, locals }) => {
    const f = await request.formData();
    return prepare(locals, "accrue_loan_interest", { through: str(f, "through") || undefined, ...(str(f, "loanId") ? { loanId: str(f, "loanId") } : {}) });
  },
  reclass: async ({ request, locals }) => prepare(locals, "reclassify_current_maturities", { asOf: str(await request.formData(), "asOf") || undefined }),
  test: async ({ request, locals }) => {
    const f = await request.formData();
    return prepare(locals, "test_covenants", { asOf: str(f, "asOf") || undefined, ...(str(f, "loanId") ? { loanId: str(f, "loanId") } : {}) });
  },
};
