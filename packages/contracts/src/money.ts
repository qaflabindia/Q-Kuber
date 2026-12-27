/**
 * Money is integer minor units (paise) as bigint in the domain, and as a decimal
 * integer string on the wire and in stored events. `number` is never used for money.
 */
import { z } from "zod";

declare const PaiseBrand: unique symbol;
/** An amount in paise. Debit positive, credit negative when used on a ledger line. */
export type Paise = bigint & { readonly [PaiseBrand]: true };

/** Wire format: "-12345". */
export const MinorString = z.string().regex(/^-?\d{1,20}$/, "amount must be an integer number of paise");
export type MinorString = z.infer<typeof MinorString>;

export const paise = (v: bigint | number | string): Paise => {
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new RangeError(`not an integer paise amount: ${v}`);
    return BigInt(v) as Paise;
  }
  if (typeof v === "string") {
    if (!/^-?\d+$/.test(v)) throw new RangeError(`not an integer paise amount: ${v}`);
    return BigInt(v) as Paise;
  }
  return v as Paise;
};

export const toWire = (p: bigint): MinorString => p.toString();
export const fromWire = (s: string): Paise => paise(s);

const CLEAN = /[,\s₹]|INR|Rs\.?/gi;

/** Parse "1,20,000.50", "₹450", "(1,000)" into paise; half-up rounding to the paisa. */
export function parseAmount(text: string): Paise {
  let t = text.replace(CLEAN, "").trim();
  let neg = false;
  if (t.startsWith("(") && t.endsWith(")")) { neg = true; t = t.slice(1, -1); }
  if (t.startsWith("-")) { neg = !neg; t = t.slice(1); }
  const m = /^(\d+)(?:\.(\d+))?$/.exec(t);
  if (!m) throw new RangeError(`not an amount: ${text}`);
  const whole = BigInt(m[1]!);
  const frac = (m[2] ?? "").padEnd(3, "0");
  let p = whole * 100n + BigInt(frac.slice(0, 2));
  if (Number(frac[2]) >= 5) p += 1n;
  return paise(neg ? -p : p);
}

/** Indian grouping: ₹12,34,567.89 */
export function formatINR(p: bigint): string {
  const neg = p < 0n;
  const abs = neg ? -p : p;
  const rupees = (abs / 100n).toString();
  const ps = (abs % 100n).toString().padStart(2, "0");
  let head = rupees.length > 3 ? rupees.slice(0, -3) : "";
  const tail = rupees.length > 3 ? rupees.slice(-3) : rupees;
  const groups: string[] = [];
  while (head.length > 2) { groups.unshift(head.slice(-2)); head = head.slice(0, -2); }
  if (head) groups.unshift(head);
  return `${neg ? "-" : ""}₹${[...groups, tail].join(",")}.${ps}`;
}

export const sum = (xs: Iterable<bigint>): bigint => { let s = 0n; for (const x of xs) s += x; return s; };

// ------------------------------------------------------------------ currency (FIN-GL-04, FIN-FX-01..05)
/**
 * Every book keeps its ledger in its functional currency (INR unless the book says otherwise), in minor units of two
 * decimals: balances, reports, closes and the chain are in that currency. A line on a monetary account (a party's
 * receivable or payable, a bank account) may also carry its foreign-currency amount (`Line.fx`): the invoice in
 * dollars, its rate, and later its settlement and revaluation. Every line of a book whose reporting currency differs
 * from its functional currency also carries its reporting amount (`Line.reporting`). Rates come from the tenant's
 * rates table (modules/rates) when a journal is posted and are kept on the line, never recomputed.
 */
export const BOOK_CURRENCY = "INR" as const;
/** Minor-unit exponent per supported currency (ISO 4217): amounts are integers in 10^-exponent units. */
export const CURRENCY_EXPONENT: Readonly<Record<string, number>> = Object.freeze({
  INR: 2, USD: 2, EUR: 2, GBP: 2, AED: 2, SGD: 2, AUD: 2, CAD: 2, CHF: 2, HKD: 2, SAR: 2, NZD: 2, JPY: 0,
  CNY: 2, SEK: 2, NOK: 2, DKK: 2, ZAR: 2, MYR: 2, THB: 2, IDR: 2, PHP: 2, QAR: 2, KRW: 0, BHD: 3, KWD: 3, OMR: 3,
  LKR: 2, BDT: 2, NPR: 2, MUR: 2, KES: 2, NGN: 2, BRL: 2, MXN: 2, PLN: 2, CZK: 2, HUF: 2, TRY: 2, ILS: 2, EGP: 2, VND: 0, TWD: 2,
});
/** A currency a book may keep its ledger or report in: supported and with two decimals (the ledger's minor unit). */
export const isLedgerCurrency = (currency: string): boolean => CURRENCY_EXPONENT[currency] === 2;
/** True when `currency` (absent means the book currency) is the book's own. */
export const isBookCurrency = (currency?: string | null, book: string = BOOK_CURRENCY): boolean => currency === undefined || currency === null || currency === book;
/** A currency a line may carry as its foreign amount: supported, and not the book's own. */
export const isForeignCurrency = (currency: string, book: string = BOOK_CURRENCY): boolean => currency !== book && CURRENCY_EXPONENT[currency] !== undefined;

/**
 * A rate is units of the book's currency per one unit of the other currency, positive, up to 10 decimals ("83.415",
 * "0.0119882515"); held as an integer x 10^10. Ten decimals keep an inverted rate (USD per rupee) exact to the cent.
 */
export const RATE_DECIMALS = 10;
const RATE_SCALE = 10n ** BigInt(RATE_DECIMALS);
export const RATE_PATTERN = /^\d{1,9}(\.\d{1,10})?$/;
export function parseRate(rate: string): bigint {
  if (!RATE_PATTERN.test(rate)) throw new RangeError(`not a rate: ${rate} (units per unit, up to ${RATE_DECIMALS} decimals)`);
  const [w, f = ""] = rate.split(".");
  const scaled = BigInt(w!) * RATE_SCALE + BigInt(f.padEnd(RATE_DECIMALS, "0"));
  if (scaled === 0n) throw new RangeError("a rate must be positive");
  return scaled;
}
/** A scaled rate (x 10^10) back to its shortest decimal string. */
export function formatRate(scaled: bigint): string {
  const w = scaled / RATE_SCALE, f = String(scaled % RATE_SCALE).padStart(RATE_DECIMALS, "0").replace(/0+$/, "");
  return f ? `${w}.${f}` : String(w);
}
/** 1 / rate, to 10 decimals, half up. */
export function invertRate(rate: string): string { return formatRate(divRound(RATE_SCALE * RATE_SCALE, parseRate(rate))); }
/** a x b (a cross rate through a third currency), to 10 decimals, half up. */
export function multiplyRates(a: string, b: string): string { return formatRate(divRound(parseRate(a) * parseRate(b), RATE_SCALE)); }
/** Divide, rounding half away from zero (the paisa rounding used throughout). */
export function divRound(n: bigint, d: bigint): bigint {
  if (d === 0n) throw new RangeError("division by zero");
  const neg = (n < 0n) !== (d < 0n), a = n < 0n ? -n : n, b = d < 0n ? -d : d;
  const q = (a + b / 2n) / b;
  return neg ? -q : q;
}
/** Book minor units (two decimals) for `minor` units of `currency` at `rate` (book currency per unit). */
export function toBookMinor(minor: bigint, currency: string, rate: string): bigint {
  const exp = CURRENCY_EXPONENT[currency];
  if (exp === undefined) throw new RangeError(`currency ${currency} is not supported`);
  // paise = minor x 10^-exp units x rate rupees x 100 paise = minor x rateScaled x 10^(2-exp) / 10^6
  const num = minor * parseRate(rate) * (exp <= 2 ? 10n ** BigInt(2 - exp) : 1n);
  return divRound(num, RATE_SCALE * (exp > 2 ? 10n ** BigInt(exp - 2) : 1n));
}
/** Parse a foreign amount in major units ("12,500.00") into the currency's minor units, half-up. */
export function parseForeign(text: string, currency: string): bigint {
  const exp = CURRENCY_EXPONENT[currency];
  if (exp === undefined) throw new RangeError(`currency ${currency} is not supported`);
  const t = text.replace(/[,\s]/g, "");
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(t);
  if (!m) throw new RangeError(`not an amount: ${text}`);
  const frac = (m[3] ?? "").padEnd(exp + 1, "0");
  let v = BigInt(m[2]!) * 10n ** BigInt(exp) + (exp ? BigInt(frac.slice(0, exp)) : 0n);
  if (Number(frac[exp]) >= 5) v += 1n;
  return m[1] ? -v : v;
}
/** "USD 12,500.00" */
export function formatForeign(minor: bigint, currency: string): string {
  const exp = CURRENCY_EXPONENT[currency] ?? 2, neg = minor < 0n, a = neg ? -minor : minor, unit = 10n ** BigInt(exp);
  const whole = (a / unit).toLocaleString("en-US");
  return `${neg ? "-" : ""}${currency} ${whole}${exp ? "." + String(a % unit).padStart(exp, "0") : ""}`;
}
