import { fail } from "@sveltejs/kit";
import { investmentsApi } from "$lib/server/api";
import { paise, prepare, problem } from "$lib/server/subledger-page";
import type { Actions, PageServerLoad } from "./$types";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const rupees = (p: string) => (Number(BigInt(p)) / 100).toFixed(2);
const amount = (f: FormData, k = "amount") => { const p = paise(f.get(k)); return p === null || p === "0" ? null : rupees(p); };
const bad = (what = "the amount") => fail(400, { code: "bad_amount", message: `Enter ${what} in rupees.` });

/**
 * Custodian statement lines, one per line: ISIN (or instrument code), quantity, and optionally the value in rupees,
 * separated by commas or tabs, e.g. "INE009A01021, 30, 51000".
 */
function holdings(text: string) {
  return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^isin\b/i.test(l)).map((l) => {
    const [id = "", quantity = "", value = ""] = l.split(/\s*[,\t;]\s*/);
    const v = value ? paise(value) : null;
    return { ...( /^[A-Z]{2}[A-Z0-9]{9}\d$/.test(id.toUpperCase()) ? { isin: id.toUpperCase() } : { instrumentId: id }), quantity: quantity.replace(/,/g, ""), value: v };
  });
}

/** FIN-INS-01: holdings by instrument and lot, prices with source and time, income, fair value and custodian reconciliation. */
export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!, acc = locals.accounting!;
  const q = (k: string) => { const v = url.searchParams.get(k) ?? ""; return ISO.test(v) ? v : null; };
  const to = q("to") ?? acc.today, from = q("from") ?? (acc.from <= to ? acc.from : to);
  const view = await investmentsApi(s, s.book!).view(from, to).catch(() => null);
  return { from, to, view, today: acc.today };
};

export const actions: Actions = {
  instrument: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try {
      const i = await investmentsApi(s, s.book!).setInstrument({ name: str(f, "name"), isin: str(f, "isin") || null, kind: str(f, "kind") || "equity", classification: str(f, "classification") || "fvtpl",
        term: str(f, "term") || "non_current", holder: str(f, "holder") || null, custodian: str(f, "custodian") || null, account: str(f, "account") || null,
        priceSource: str(f, "priceSource") || null, maxPriceAgeDays: Number(str(f, "maxAge") || 7), ...(str(f, "instrumentId") ? { instrumentId: str(f, "instrumentId") } : {}) });
      return { done: `Instrument ${i.instrumentId} saved.` };
    } catch (e) { return problem(e, "Could not save the instrument."); }
  },
  price: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try {
      const r = await investmentsApi(s, s.book!).prices([{ instrumentId: str(f, "instrumentId"), date: str(f, "date"), price: str(f, "price").replace(/,/g, ""), source: str(f, "source") }]);
      return { done: `${r.recorded} price recorded at ${r.at}.` };
    } catch (e) { return problem(e, "Could not record the price."); }
  },
  reconcile: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try {
      const r = await investmentsApi(s, s.book!).reconcile({ custodian: str(f, "custodian"), asOf: str(f, "asOf"), holdings: holdings(str(f, "lines")) });
      return { done: r.matched ? "The custodian's statement agrees with the books." : `${r.lines.filter((l) => l.quantityDiff !== "0" || (l.valueDiff ?? "0") !== "0").length} difference(s) with the custodian's statement.` };
    } catch (e) { return problem(e, "Could not reconcile the statement."); }
  },
  buy: async ({ request, locals }) => {
    const f = await request.formData(), a = amount(f);
    if (!a) return bad();
    return prepare(locals, "buy_investment", { instrumentId: str(f, "instrumentId"), quantity: str(f, "quantity"), amount: a, date: str(f, "date") || undefined, bankAccountId: str(f, "bank") });
  },
  sell: async ({ request, locals }) => {
    const f = await request.formData(), a = amount(f, "proceeds");
    if (!a) return bad("the proceeds");
    const lots = f.getAll("lots").map(String).filter(Boolean);
    return prepare(locals, "sell_investment", { instrumentId: str(f, "instrumentId"), quantity: str(f, "quantity"), proceeds: a, date: str(f, "date") || undefined, bankAccountId: str(f, "bank"), ...(lots.length ? { lots } : {}) });
  },
  income: async ({ request, locals }) => {
    const f = await request.formData(), a = amount(f);
    if (!a) return bad();
    return prepare(locals, "record_investment_income", { instrumentId: str(f, "instrumentId"), kind: str(f, "kind") === "interest" ? "interest" : "dividend", amount: a, date: str(f, "date") || undefined, bankAccountId: str(f, "bank") });
  },
  revalue: async ({ request, locals }) => {
    const f = await request.formData();
    return prepare(locals, "revalue_investments", { asOf: str(f, "asOf") || undefined, ...(str(f, "instrumentId") ? { instrumentId: str(f, "instrumentId") } : {}) });
  },
};
