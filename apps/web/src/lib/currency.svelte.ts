/**
 * The book's currency for what a page shows. The root layout sets it once per render (Svelte renders a request
 * synchronously, so concurrent requests never interleave); amounts and labels then follow the book instead of
 * assuming the rupee. Pages that are rupee by law (GST, TDS) keep importing from $lib/format.
 */
import { inr as inrIn, money as moneyIn, inrShort as inrShortIn, currencySymbol } from "./format";

let code = $state("INR");
export const setBookCurrency = (c?: string | null): void => { code = c && /^[A-Z]{3}$/.test(c) ? c : "INR"; };
export const bookCurrency = (): string => code;
export const bookSymbol = (): string => currencySymbol(code);
/** A label written with the rupee sign, in the book's symbol (unchanged for a rupee book). */
export const forBook = (text: string): string => (code === "INR" ? text : text.replaceAll("₹", currencySymbol(code)));

type Opts = { sign?: boolean; decimals?: boolean };
export const inr = (minor: string | bigint, opts: Opts = {}): string => (code === "INR" ? inrIn(minor, opts) : moneyIn(minor, code, opts));
export const money = (minor: string | bigint, currency?: string, opts: Opts = {}): string => moneyIn(minor, currency ?? code, opts);
/** Headline figures: lakh and crore for the rupee, thousands and millions otherwise. */
export function inrShort(minor: string | bigint): string {
  if (code === "INR") return inrShortIn(minor);
  const p = typeof minor === "bigint" ? minor : BigInt(minor || "0");
  const neg = p < 0n, r = Number((neg ? -p : p) / 100n);
  const s = r >= 1e9 ? `${(r / 1e9).toFixed(2)} B` : r >= 1e6 ? `${(r / 1e6).toFixed(2)} M` : r >= 1e3 ? `${(r / 1e3).toFixed(1)} K` : r.toLocaleString("en-US");
  return `${neg ? "−" : ""}${currencySymbol(code)}${s}`;
}
