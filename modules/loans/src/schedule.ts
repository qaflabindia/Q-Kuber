/**
 * Loan arithmetic (FIN-CASH-06), pure and in integers (paise; rates as fractions x 10^10):
 *
 *   rateOn        the contract rate, or the latest reset in force on a date (floating-rate loans)
 *   dueDates      instalment dates: the first due date, then every `everyMonths` months (day kept, clamped to the month end)
 *   schedule      the remaining instalments from the outstanding principal on a date: EMI (equal instalments of principal
 *                 and interest, the bank's formula, rounded to the paisa, the last one taking what is left), equal
 *                 principal, or bullet; interest at the period rate on the opening balance of each instalment
 *   currentPortion principal falling due within twelve months of a date: what is shown as current maturities
 *   accrue        interest for a span of days on each day's closing principal at the rate in force that day, by the
 *                 contract's day count (ACT/365 or ACT/360), rounded once at the end
 */
import { divRound, type EventData } from "@kuber/contracts";

export type Loan = Omit<EventData<"LoanSet">, "bookId">;
export interface RateReset { from: string; annual: string; reason: string }
export const SCALE = 10n ** 10n;

/** "9.5" (percent, up to 6 decimals) as a fraction x 10^10: 950000000. */
export function percent(p: string): bigint {
  const m = /^(\d{1,3})(?:\.(\d{1,6}))?$/.exec(p);
  if (!m) throw new RangeError(`not a percentage: ${p}`);
  return (BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"))) * 100n;
}
/** A fraction x 10^10 as a percentage with up to 6 decimals. */
export function percentText(f: bigint): string {
  const u = divRound(f, 100n), w = u / 1_000_000n, d = String(u % 1_000_000n).padStart(6, "0").replace(/0+$/, "");
  return d ? `${w}.${d}` : String(w);
}

export const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
export const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
export function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  const t = y * 12 + (m - 1) + n, yy = Math.floor(t / 12), mm = t % 12;
  const last = new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate();
  return `${String(yy).padStart(4, "0")}-${String(mm + 1).padStart(2, "0")}-${String(Math.min(d, last)).padStart(2, "0")}`;
}

export function rateOn(loan: Pick<Loan, "rate">, resets: RateReset[], date: string): string {
  const r = resets.filter((x) => x.from <= date).sort((a, b) => a.from.localeCompare(b.from)).at(-1);
  return r ? r.annual : loan.rate.annual;
}

export function dueDates(loan: Pick<Loan, "repayment">): string[] {
  const { firstDue, instalments, everyMonths } = loan.repayment;
  return Array.from({ length: instalments }, (_, k) => addMonths(firstDue, k * everyMonths));
}

export interface Instalment { due: string; opening: string; principal: string; interest: string; payment: string; closing: string; rate: string }

/** The remaining instalments for `outstanding` paise after `asOf`, at the rate in force on `asOf`. */
export function schedule(loan: Pick<Loan, "rate" | "repayment" | "maturityDate">, resets: RateReset[], outstanding: bigint, asOf: string): Instalment[] {
  if (outstanding <= 0n) return [];
  let dues = dueDates(loan).filter((d) => d > asOf);
  if (!dues.length) dues = [loan.maturityDate > asOf ? loan.maturityDate : addDays(asOf, 1)];   // past the last instalment: all of it is due
  const annual = rateOn(loan, resets, asOf), r = percent(annual) * BigInt(loan.repayment.everyMonths) / 12n;
  const n = dues.length, method = loan.repayment.method;
  let emi = 0n;
  if (method === "emi") {
    const rf = Number(r) / Number(SCALE), P = Number(outstanding);
    emi = BigInt(Math.round(rf === 0 ? P / n : (P * rf) / (1 - Math.pow(1 + rf, -n))));
  }
  const equal = outstanding / BigInt(n);
  const out: Instalment[] = [];
  let bal = outstanding;
  dues.forEach((due, i) => {
    const interest = divRound(bal * r, SCALE), last = i === n - 1;
    let principal = method === "bullet" ? 0n : method === "equal_principal" ? equal : emi - interest;
    if (principal < 0n) principal = 0n;
    if (last || principal > bal) principal = bal;
    out.push({ due, opening: bal.toString(), principal: principal.toString(), interest: interest.toString(), payment: (principal + interest).toString(), closing: (bal - principal).toString(), rate: annual });
    bal -= principal;
  });
  return out;
}

export const currentPortion = (rows: Instalment[], asOf: string) => rows.filter((x) => x.due <= addMonths(asOf, 12)).reduce((t, x) => t + BigInt(x.principal), 0n);

/**
 * Interest on each day's closing principal in (`fromExclusive`, `toInclusive`]: `moves` are principal changes by date
 * (positive: more owed), `opening` the principal at the end of `fromExclusive`.
 */
export function accrue(loan: Pick<Loan, "rate" | "dayCount">, resets: RateReset[], opening: bigint, moves: { date: string; amount: bigint }[], fromExclusive: string, toInclusive: string) {
  const denom = loan.dayCount === "ACT/360" ? 360n : 365n;
  let bal = opening, sum = 0n, days = 0;
  const by = new Map<string, bigint>();
  for (const m of moves) if (m.date > fromExclusive && m.date <= toInclusive) by.set(m.date, (by.get(m.date) ?? 0n) + m.amount);
  for (let d = addDays(fromExclusive, 1); d <= toInclusive; d = addDays(d, 1)) {
    bal += by.get(d) ?? 0n;
    if (bal > 0n) sum += bal * percent(rateOn(loan, resets, d));
    days++;
  }
  return { interest: divRound(sum, denom * SCALE), days, closing: bal };
}

/** A cash flow of the borrower (paise): positive received (a drawdown), negative paid (a fee, an instalment). */
export interface Flow { date: string; amount: bigint }

/** Present value at `at` of `flows` at an annual effective rate `r`, compounded by actual days over 365. */
const pvAt = (flows: Flow[], r: number, at: string) => flows.reduce((t, f) => t + Number(f.amount) * Math.pow(1 + r, -daysBetween(at, f.date) / 365), 0);

/** The annual effective rate that makes `flows` worth nothing on their first date, or null when there is none. */
export function effectiveRate(flows: Flow[]): number | null {
  if (!flows.length) return null;
  const t0 = flows.reduce((m, f) => (f.date < m ? f.date : m), flows[0]!.date);
  let lo = -0.95, hi = 10, flo = pvAt(flows, lo, t0), fhi = pvAt(flows, hi, t0);
  if (!Number.isFinite(flo) || !Number.isFinite(fhi) || Math.sign(flo) === Math.sign(fhi)) return null;
  for (let i = 0; i < 200 && hi - lo > 1e-14; i++) {
    const mid = (lo + hi) / 2, fm = pvAt(flows, mid, t0);
    if (Math.sign(fm) === Math.sign(flo)) { lo = mid; flo = fm; } else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * Upfront fees still unamortised at `at` by the effective interest method (IFRS 9 B5.4.1-B5.4.3 / Ind AS 109,
 * ASC 835-30, FRS 102 s.11.15-20): the borrowing's amortised cost without the fees less its amortised cost with them,
 * each the present value of the instalments still to come at the effective rate of all the cash flows (those paid so
 * far, the fees, and the instalments to come). On the drawdown date that is the fees; at the last instalment, nothing.
 * The rates are re-solved from the flows known on each date, so a prepayment or a rate reset is caught up at once
 * (B5.4.6). `past` and `fees` are on or before `at`, `future` after it.
 */
export function unamortisedFees(past: Flow[], fees: Flow[], future: Flow[], at: string): bigint {
  const total = fees.reduce((t, f) => t - f.amount, 0n);
  if (total <= 0n || !future.length) return 0n;
  const r0 = effectiveRate([...past, ...future]), r = effectiveRate([...past, ...fees, ...future]);
  if (r0 === null || r === null) return 0n;
  const u = BigInt(Math.round(pvAt(future, r, at) - pvAt(future, r0, at)));     // −carrying with fees − (−carrying without)
  return u < 0n ? 0n : u > total ? total : u;
}
