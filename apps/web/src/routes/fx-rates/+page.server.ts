import { fail } from "@sveltejs/kit";
import { ratesApi } from "$lib/server/api";
import { problem } from "$lib/server/subledger-page";
import type { Actions, PageServerLoad } from "./$types";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const CCY = /^[A-Z]{3}$/;
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();

/** FIN-FX-01..03: the exchange rates table (approved and awaiting approval), feeds and files, gaps, the policy and each book's currencies. */
export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!, acc = locals.accounting!, r = ratesApi(s);
  const q = (k: string) => { const v = url.searchParams.get(k) ?? ""; return ISO.test(v) ? v : null; };
  const c = (k: string) => { const v = (url.searchParams.get(k) ?? "").toUpperCase(); return CCY.test(v) ? v : undefined; };
  const to = q("to") ?? acc.today, from = q("from") ?? `${to.slice(0, 7)}-01`;
  const pair = { base: c("base"), quote: c("quote") };
  const [table, pending, gaps, books] = await Promise.all([
    r.list({ ...pair, from, to }).catch(() => null),
    r.list({ pending: true }).catch(() => null),
    r.gaps(from <= to ? from : to, to).catch(() => null),
    r.books().catch(() => []),
  ]);
  return { from, to, ...pair, table, pending: pending?.rates ?? [], gaps, books, today: acc.today, me: s.principal };
};

export const actions: Actions = {
  record: async ({ request, locals }) => {
    const f = await request.formData();
    const rate = { date: str(f, "date"), base: str(f, "base").toUpperCase(), quote: str(f, "quote").toUpperCase(), rate: str(f, "rate").replace(/,/g, ""), type: str(f, "type") || "spot" };
    if (!ISO.test(rate.date) || !CCY.test(rate.base) || !CCY.test(rate.quote) || !rate.rate) return fail(400, { code: "bad_rate", message: "Enter a date, two currency codes and the rate." });
    try { const r = await ratesApi(locals.session!).record(str(f, "source") || "manual", [rate]); return { done: r.recorded ? "Rate recorded; it is used once another person approves it." : "That rate is already in the table." }; }
    catch (e) { return problem(e, "Could not record the rate."); }
  },
  import: async ({ request, locals }) => {
    const f = await request.formData(), file = f.get("file");
    const text = file instanceof File && file.size ? await file.text() : str(f, "text");
    const format = str(f, "format") === "ecb" || /<Cube\s+time=/.test(text) ? "ecb" : "csv";
    if (text.length < 10) return fail(400, { code: "no_file", message: "Choose a file or paste the rates." });
    try { const r = await ratesApi(locals.session!).importFile(format, text, str(f, "source") || (format === "ecb" ? "ECB" : "file")); return { done: `${r.recorded} rate(s) recorded from ${r.rows} row(s)${r.skipped ? `, ${r.skipped} already in the table` : ""}; they are used once approved.` }; }
    catch (e) { return problem(e, "Could not import the rates."); }
  },
  ecb: async ({ locals }) => {
    try { const r = await ratesApi(locals.session!).fetchEcb(); return { done: `ECB reference rates: ${r.recorded} new rate(s) from ${r.rows}${r.problems.length ? `; ${r.problems.length} problem(s): ${r.problems.slice(0, 3).join("; ")}` : ""}.` }; }
    catch (e) { return problem(e, "Could not fetch the ECB rates."); }
  },
  approve: async ({ request, locals }) => {
    const ids = (await request.formData()).getAll("rateId").map(String).filter(Boolean);
    if (!ids.length) return fail(400, { code: "none", message: "Tick the rates to approve." });
    try { const r = await ratesApi(locals.session!).approve(ids); return { done: `${r.approved} rate(s) approved.` }; }
    catch (e) { return problem(e, "Could not approve the rates."); }
  },
  reject: async ({ request, locals }) => {
    const f = await request.formData();
    try { await ratesApi(locals.session!).reject(str(f, "rateId"), str(f, "reason")); return { done: "Rate rejected." }; }
    catch (e) { return problem(e, "Could not reject the rate."); }
  },
  policy: async ({ request, locals }) => {
    const f = await request.formData(), list = (k: string) => str(f, k).split(/[\s,;]+/).filter(Boolean);
    try {
      await ratesApi(locals.session!).policy({ pivots: list("pivots").map((x) => x.toUpperCase()), maxAgeDays: Number(str(f, "maxAgeDays") || "4"), trustedFeeds: list("trustedFeeds") });
      return { done: "Rate policy saved." };
    } catch (e) { return problem(e, "Could not save the policy."); }
  },
  reporting: async ({ request, locals }) => {
    const f = await request.formData();
    try { await ratesApi(locals.session!).reportingCurrency(str(f, "book"), str(f, "currency").toUpperCase(), str(f, "from"), str(f, "reason")); return { done: "Reporting currency changed." }; }
    catch (e) { return problem(e, "Could not change the reporting currency."); }
  },
};
