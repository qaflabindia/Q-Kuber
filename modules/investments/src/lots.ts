/**
 * Investment arithmetic (FIN-INS-01), pure and in integers:
 *
 *   units      quantities in units with up to 4 decimals (mutual fund units, bonds, shares), held as x 10^4
 *   price      a price per unit in rupees with up to 6 decimals (NAV, quote), held as x 10^6
 *   valueOf    quantity x price, in paise, rounded half away from zero
 *   consume    a sale takes its quantity from the lots it names (specific identification) or, if none, the oldest first
 *              (FIFO); each lot gives up cost in proportion to the units taken, and the last units of a lot take what is
 *              left of its cost, so a lot is never consumed twice and its cost is always used up exactly
 *   isStale    a price older than the instrument's maximum age on the valuation date
 */
import { divRound } from "@kuber/contracts";

export const UNIT = 10_000n, MICRO = 1_000_000n;
export function units(q: string): bigint {
  const m = /^(\d{1,15})(?:\.(\d{1,4}))?$/.exec(q);
  if (!m) throw new RangeError(`not a quantity: ${q}`);
  return BigInt(m[1]!) * UNIT + BigInt((m[2] ?? "").padEnd(4, "0"));
}
export function unitsText(u: bigint): string {
  const n = u < 0n ? -u : u, w = n / UNIT, f = String(n % UNIT).padStart(4, "0").replace(/0+$/, "");
  return `${u < 0n ? "-" : ""}${w}${f ? `.${f}` : ""}`;
}
export function price(p: string): bigint {
  const m = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(p);
  if (!m) throw new RangeError(`not a price: ${p}`);
  return BigInt(m[1]!) * MICRO + BigInt((m[2] ?? "").padEnd(6, "0"));
}
/** Paise for `u` units (x 10^4) at `p` rupees per unit (x 10^6). */
export const valueOf = (u: bigint, p: bigint) => divRound(u * p * 100n, UNIT * MICRO);
/** A share of `amount` for `part` of `whole` units, rounded; the whole of it when `part` is all of `whole`. */
export const share = (amount: bigint, part: bigint, whole: bigint) => (whole === 0n ? 0n : part === whole ? amount : divRound(amount * part, whole));

export interface Lot { lotId: string; date: string; quantity: bigint; cost: bigint; remaining: bigint; remainingCost: bigint }
export interface Take { lotId: string; quantity: bigint; cost: bigint }

/** Take `quantity` from `lots` (in the order of `named`, or oldest first); null when they do not hold enough. */
export function consume(lots: Lot[], quantity: bigint, named?: string[]): Take[] | null {
  const pool = named?.length ? named.map((id) => lots.find((l) => l.lotId === id)).filter((l): l is Lot => !!l) : [...lots].sort((a, b) => a.date.localeCompare(b.date) || a.lotId.localeCompare(b.lotId));
  if (named?.length && (pool.length !== named.length || new Set(named).size !== named.length)) return null;
  const out: Take[] = [];
  let left = quantity;
  for (const l of pool) {
    if (left === 0n) break;
    if (l.remaining <= 0n) continue;
    const q = left < l.remaining ? left : l.remaining;
    out.push({ lotId: l.lotId, quantity: q, cost: share(l.remainingCost, q, l.remaining) });
    left -= q;
  }
  return left === 0n ? out : null;
}

export const ageDays = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
export const isStale = (priceDate: string, asOf: string, maxAgeDays: number) => ageDays(priceDate, asOf) > maxAgeDays;
