import { fail } from "@sveltejs/kit";
import { api, taxApi } from "$lib/server/api";
import { paise, prepare, problem } from "$lib/server/subledger-page";
import type { Actions, PageServerLoad } from "./$types";

const MONTH = /^\d{4}-\d{2}$/, ISO = /^\d{4}-\d{2}-\d{2}$/;
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();

/** FIN-TAX-01..04: the rule register, TDS, the GSTR-2B reconciliation, input-credit reversals and returns. */
export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!, t = taxApi(s, s.book!);
  const asked = url.searchParams.get("period") ?? "";
  const period = MONTH.test(asked) ? asked : locals.accounting!.to.slice(0, 7);
  const [rules, view, rec, tds, accounts] = await Promise.all([
    t.rules().catch(() => null), t.view().catch(() => null), t.reconciliation(period).catch(() => null), t.tds().catch(() => null), api(s).accounts(s.book!).catch(() => []),
  ]);
  const banks = accounts.filter((x) => x.nature === "asset" && x.is_cash_like).map((x) => ({ id: x.account_id, name: x.name }));
  return { period, rules, view, rec, tds, banks, today: locals.accounting!.today, me: s.principal };
};

const done = (message: string) => ({ done: message });
export const actions: Actions = {
  starters: async ({ locals }) => {
    const s = locals.session!;
    try { const r = await taxApi(s, s.book!).proposeStarters(); return done(r.length ? `${r.length} rule(s) proposed. Another person checks each against its source and approves it.` : "The starter rules are already in the register."); }
    catch (e) { return problem(e, "Could not propose the rules."); }
  },
  approveRule: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await taxApi(s, s.book!).approveRule(str(f, "ruleId"), Number(str(f, "version"))); return done("Rule approved. It applies from its effective date."); }
    catch (e) { return problem(e, "Could not approve the rule."); }
  },
  deduct: async ({ request, locals }) => {
    const f = await request.formData();
    const ref = str(f, "ref"), section = str(f, "section").toUpperCase();
    if (!ref || !section) return fail(400, { code: "bad_request", message: "Choose the section and give the bill (journal:account:party) or the advance's journal." });
    const cert = str(f, "certNo");
    return prepare(locals, "deduct_tds", { section, ...(ref.includes(":") ? { itemId: ref } : { advanceJournalId: ref }), ...(str(f, "date") ? { date: str(f, "date") } : {}),
      ...(cert ? { certificate: { number: cert, ratePercent: Number(str(f, "certRate") || "0"), validTo: str(f, "certTo") } } : {}) });
  },
  deposit: async ({ request, locals }) => {
    const f = await request.formData();
    if (!MONTH.test(str(f, "period")) || !ISO.test(str(f, "depositedOn"))) return fail(400, { code: "bad_request", message: "Give the month of deduction and the deposit date." });
    return prepare(locals, "deposit_tds", { period: str(f, "period"), ...(str(f, "section") ? { section: str(f, "section").toUpperCase() } : {}), bankAccount: str(f, "bankAccount") || "BANK",
      depositedOn: str(f, "depositedOn"), bsr: str(f, "bsr"), challanNo: str(f, "challanNo") });
  },
  itc: async ({ request, locals }) => {
    const f = await request.formData();
    const amount = str(f, "amount") ? paise(f.get("amount")) : undefined;
    if (amount === null) return fail(400, { code: "bad_amount", message: "Enter the amount in rupees, or leave it empty for the full amount." });
    return prepare(locals, "reverse_itc", { journalId: str(f, "journalId"), kind: str(f, "kind"), reason: str(f, "reason"), ...(str(f, "date") ? { date: str(f, "date") } : {}),
      ...(amount ? { amount: (Number(BigInt(amount)) / 100).toFixed(2) } : {}) });
  },
  /** GSTR-2B lines pasted as "GSTIN, document, date, taxable, tax[, not available]" (amounts in rupees). */
  import2b: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData(), period = str(f, "period");
    if (!MONTH.test(period)) return fail(400, { code: "bad_request", message: "Choose the GSTR-2B month." });
    const lines = [];
    for (const [n, raw] of str(f, "lines").split(/\r?\n/).entries()) {
      if (!raw.trim()) continue;
      const [gstin, doc, date, taxable, tax, flag] = raw.split(",").map((x) => x.trim());
      const tv = paise(taxable ?? null), tx = paise(tax ?? null);
      if (!gstin || gstin.length !== 15 || !doc || !date || !ISO.test(date) || tv === null || tx === null)
        return fail(400, { code: "bad_line", message: `Line ${n + 1}: write it as GSTIN, document, YYYY-MM-DD, taxable, tax (add "not available" when 2B says so).` });
      lines.push({ supplierGstin: gstin.toUpperCase(), docNo: doc, date, taxable: tv, tax: tx, itcAvailable: !/not/i.test(flag ?? "") });
    }
    if (!lines.length) return fail(400, { code: "bad_request", message: "Paste at least one GSTR-2B line." });
    try { const r = await taxApi(s, s.book!).import2b(period, lines); return done(`Imported ${r.lines} line(s) for ${period}; the reconciliation below uses them.`); }
    catch (e) { return problem(e, "Could not import GSTR-2B."); }
  },
  eligibility: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await taxApi(s, s.book!).eligibility(str(f, "journalId"), str(f, "eligible") === "yes", str(f, "reason")); return done("Eligibility recorded."); }
    catch (e) { return problem(e, "Could not record the decision."); }
  },
  prepareReturn: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { const r = await taxApi(s, s.book!).prepare(str(f, "form"), str(f, "period")); return done(`${r.form} ${r.period} version ${r.latest.version} is ${r.status}. It is not filed until the portal's acknowledgement is recorded.`); }
    catch (e) { return problem(e, "Could not prepare the return."); }
  },
  review: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { const r = await taxApi(s, s.book!).review(str(f, "returnId"), str(f, "decision") === "returned" ? "returned" : "approved", str(f, "note") || null); return done(`Return ${r.status}.`); }
    catch (e) { return problem(e, "Could not record the review."); }
  },
  submit: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await taxApi(s, s.book!).submit(str(f, "returnId"), str(f, "channel") || "GST portal"); return done("Submission recorded. Record the acknowledgement when the portal gives it."); }
    catch (e) { return problem(e, "Could not record the submission."); }
  },
  acknowledge: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await taxApi(s, s.book!).acknowledge(str(f, "returnId"), str(f, "ackNo"), str(f, "ackDate")); return done("Filed: the acknowledgement is kept with the return."); }
    catch (e) { return problem(e, "Could not record the acknowledgement."); }
  },
  reject: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await taxApi(s, s.book!).reject(str(f, "returnId"), str(f, "reason")); return done("Rejection recorded; the return stays unfiled and a case is open."); }
    catch (e) { return problem(e, "Could not record the rejection."); }
  },
  resolveCase: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await taxApi(s, s.book!).resolveCase(str(f, "caseId"), str(f, "resolution")); return done("Case closed."); }
    catch (e) { return problem(e, "Could not close the case."); }
  },
};
