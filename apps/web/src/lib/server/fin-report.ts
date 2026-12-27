import { api, ApiError, ratesApi, type FrameworkInfo, type StatementBundle } from "$lib/server/api";

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/**
 * FIN-FX-04: the statements in the currency asked for (?currency=), else the book's reporting currency. A rate missing
 * from the table shows the statements in the functional currency with the reason, never an error page.
 */
export async function statementsIn(locals: App.Locals, url: URL, q: Record<string, string>) {
  const s = locals.session!, a = api(s);
  const books = await ratesApi(s).books().catch(() => []);
  const b = books.find((x) => x.bookId === s.book);
  const functional = b?.functionalCurrency ?? "INR", reporting = b?.reportingCurrency ?? functional;
  const asked = (url.searchParams.get("currency") ?? "").toUpperCase();
  const currency = /^[A-Z]{3}$/.test(asked) ? asked : reporting;
  const currencies = [...new Set([functional, reporting, currency])];
  if (currency === functional) return { bundle: await a.finStatements(s.book!, q), currency, currencies, fxError: null as string | null };
  try { return { bundle: await a.finStatements(s.book!, { ...q, currency }), currency, currencies, fxError: null as string | null }; }
  catch (e) {
    if (!(e instanceof ApiError) || (e.code !== "fx_rate_missing" && e.code !== "bad_currency")) throw e;
    return { bundle: await a.finStatements(s.book!, q) as StatementBundle, currency: functional, currencies, fxError: e.message };
  }
}

/** FIN-RPT-01: one mapped statement (cash flow or fund flow) with its comparative, for a Reports page. */
export async function loadFinReport(locals: App.Locals, url: URL, which: "cashFlow" | "fundFlow") {
  const s = locals.session!;
  const q: Record<string, string> = {};
  for (const k of ["from", "to"]) { const v = url.searchParams.get(k); if (v && ISO.test(v)) q[k] = v; }
  const a = api(s);
  const [x, fw] = await Promise.all([statementsIn(locals, url, q), a.frameworkInfo(s.book!).catch((): FrameworkInfo | null => null)]);
  const bundle = x.bundle;
  return { which, statement: bundle.statements[which], periods: bundle.periods, framework: bundle.book.framework, mapping: bundle.mapping, mapped: fw?.mapped ?? !!bundle.mapping,
    currency: x.currency, currencies: x.currencies, fxError: x.fxError };
}
