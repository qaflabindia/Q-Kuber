/**
 * The exchange rates table (FIN-FX-02/03), pure. A rate is units of `quote` per one unit of `base`, for a date and a
 * type, with its source. Only approved rates are used; a later approved rate for the same pair, date and type
 * supersedes the earlier one for new lookups (lines already posted keep the rate they carry).
 *
 * Lookup (`lookup`) for a conversion from one currency to another on a date:
 *   - the same currency is 1;
 *   - the pair as quoted, or the opposite pair inverted (to 10 decimals);
 *   - else a cross rate through a pivot currency of the policy (USD, EUR), both legs' ids kept ("a+b");
 *   - spot: the rate for the day, or the latest within the policy's age (weekends and holidays), never a later one;
 *   - closing: the closing rate for the day, else the spot rate as above (and the line says spot);
 *   - average: the month's average rate, else the mean of the month's approved spot rates (source "computed").
 * Nothing found is a gap (`gaps`): the posting that needed it is refused until the rate is in the table.
 */
import { divRound, formatRate, invertRate, multiplyRates, parseRate, type Envelope, type EventData } from "@kuber/contracts";

export type RateType = "spot" | "average" | "closing";
export interface RateRow extends EventData<"FxRateRecorded"> {
  by: string; approvedBy: string | null; rejected: string | null; supersededBy: string | null;
}
export interface RatesPolicy { pivots: string[]; maxAgeDays: number; trustedFeeds: string[] }
export const DEFAULT_POLICY: RatesPolicy = { pivots: ["USD", "EUR"], maxAgeDays: 4, trustedFeeds: ["ECB"] };

export interface RatesState {
  version: number;
  rates: Map<string, RateRow>;
  /** `${base}/${quote}/${type}` -> date -> rateId of the approved rate in force for that date. */
  index: Map<string, Map<string, string>>;
  policy: RatesPolicy;
}
export const emptyRates = (): RatesState => ({ version: 0, rates: new Map(), index: new Map(), policy: DEFAULT_POLICY });
const key = (base: string, quote: string, type: RateType) => `${base}/${quote}/${type}`;

function indexed(s: RatesState, r: RateRow): Map<string, Map<string, string>> {
  const k = key(r.base, r.quote, r.type), m = new Map(s.index.get(k) ?? []);
  m.set(r.date, r.rateId);
  return new Map(s.index).set(k, m);
}

export function evolveRates(s: RatesState, e: Envelope): RatesState {
  const n: RatesState = { ...s, version: e.streamVersion };
  switch (e.type) {
    case "FxRateRecorded": {
      const d = e.data as EventData<"FxRateRecorded">;
      const row: RateRow = { ...d, by: e.meta.principal, approvedBy: d.approved ? e.meta.principal : null, rejected: null, supersededBy: null };
      n.rates = new Map(s.rates).set(d.rateId, row);
      if (d.approved) { n.index = indexed(s, row); if (d.supersedes) supersede(n, d.supersedes, d.rateId); }
      break;
    }
    case "FxRateApproved": {
      const d = e.data as EventData<"FxRateApproved">, r = s.rates.get(d.rateId);
      if (!r) break;
      const row = { ...r, approved: true, approvedBy: e.meta.principal };
      n.rates = new Map(s.rates).set(d.rateId, row);
      n.index = indexed(s, row);
      if (r.supersedes) supersede(n, r.supersedes, r.rateId);
      break;
    }
    case "FxRateRejected": {
      const d = e.data as EventData<"FxRateRejected">, r = s.rates.get(d.rateId);
      if (r) n.rates = new Map(s.rates).set(d.rateId, { ...r, rejected: d.reason });
      break;
    }
    case "FxPolicySet": n.policy = { ...(e.data as EventData<"FxPolicySet">) }; break;
  }
  return n;
}
function supersede(n: RatesState, old: string, by: string) {
  const r = n.rates.get(old);
  if (r) n.rates = new Map(n.rates).set(old, { ...r, supersededBy: by });
}

/** The approved rate in force for the pair and type on a date, if any (no age allowance). */
export function onDate(s: RatesState, base: string, quote: string, type: RateType, date: string): RateRow | null {
  const id = s.index.get(key(base, quote, type))?.get(date);
  return id ? s.rates.get(id) ?? null : null;
}
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export interface Resolved { rate: string; rateId: string; rateType: RateType; rateDate: string; rateSource: string; path: string }

/** One leg: the pair as quoted or inverted, for a type, on or shortly before a date. */
function leg(s: RatesState, from: string, to: string, type: RateType, date: string): Resolved | null {
  const pick = (base: string, quote: string, invert: boolean): Resolved | null => {
    let r: RateRow | null = null, used: RateType = type;
    if (type === "spot") {
      for (let i = 0; i <= s.policy.maxAgeDays && !r; i++) r = onDate(s, base, quote, "spot", addDays(date, -i));
    } else if (type === "closing") {
      r = onDate(s, base, quote, "closing", date);
      if (!r) { used = "spot"; for (let i = 0; i <= s.policy.maxAgeDays && !r; i++) r = onDate(s, base, quote, "spot", addDays(date, -i)); }
    } else {
      const month = date.slice(0, 7);
      const avg = [...(s.index.get(key(base, quote, "average")) ?? [])].filter(([d]) => d.slice(0, 7) === month).sort().at(-1);
      if (avg) r = s.rates.get(avg[1]) ?? null;
      else {
        const spots = [...(s.index.get(key(base, quote, "spot")) ?? [])].filter(([d]) => d.slice(0, 7) === month && d <= date);
        if (spots.length) {
          const mean = divRound(spots.reduce((t, [, id]) => t + parseRate(s.rates.get(id)!.rate), 0n), BigInt(spots.length));
          const rate = formatRate(mean);
          return { rate: invert ? invertRate(rate) : rate, rateId: `avg:${base}/${quote}/${month}`, rateType: "average", rateDate: spots.map(([d]) => d).sort().at(-1)!,
            rateSource: `computed: mean of ${spots.length} spot rate(s)`, path: invert ? `${quote}/${base} inverted` : `${base}/${quote}` };
        }
      }
    }
    if (!r) return null;
    return { rate: invert ? invertRate(r.rate) : r.rate, rateId: r.rateId, rateType: used, rateDate: r.date, rateSource: r.source, path: invert ? `${r.base}/${r.quote} inverted` : `${r.base}/${r.quote}` };
  };
  return pick(from, to, false) ?? pick(to, from, true);
}

/** `to` per one `from` on `date` (see the module note), or null with nothing in the table. */
export function lookup(s: RatesState, from: string, to: string, type: RateType, date: string): Resolved | null {
  if (from === to) return { rate: "1", rateId: "same", rateType: type, rateDate: date, rateSource: "same currency", path: from };
  const direct = leg(s, from, to, type, date);
  if (direct) return direct;
  for (const p of s.policy.pivots) {
    if (p === from || p === to) continue;
    const a = leg(s, from, p, type, date), b = a ? leg(s, p, to, type, date) : null;
    if (a && b) return { rate: multiplyRates(a.rate, b.rate), rateId: `${a.rateId}+${b.rateId}`, rateType: a.rateType === b.rateType ? a.rateType : "spot",
      rateDate: a.rateDate < b.rateDate ? a.rateDate : b.rateDate, rateSource: a.rateSource === b.rateSource ? a.rateSource : `${a.rateSource} × ${b.rateSource}`, path: `${a.path} × ${b.path}` };
  }
  return null;
}

const weekday = (iso: string) => { const d = new Date(`${iso}T00:00:00Z`).getUTCDay(); return d !== 0 && d !== 6; };
const monthEnd = (iso: string) => addDays(`${iso.slice(0, 7)}-01`, 32).slice(0, 7) + "-01";

/**
 * FIN-FX-03: what is missing for the pairs a tenant uses, between two dates: business days with no usable spot rate,
 * month ends with no closing rate (the spot rate is used, and listed), months with no average or spot rates, and pairs
 * whose latest rate is older than the policy allows at `today`.
 */
export function gaps(s: RatesState, pairs: [string, string][], from: string, to: string, today: string) {
  const out: { from: string; to: string; missingSpot: string[]; closingFromSpot: string[]; missingClosing: string[]; missingAverage: string[]; latest: string | null; stale: boolean }[] = [];
  for (const [a, b] of pairs) {
    const missingSpot: string[] = [], closingFromSpot: string[] = [], missingClosing: string[] = [], missingAverage: string[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      if (weekday(d) && !lookup(s, a, b, "spot", d)) missingSpot.push(d);
      const last = addDays(monthEnd(d), -1);
      if (d === last || d === to) {
        const c = lookup(s, a, b, "closing", d);
        if (!c) missingClosing.push(d); else if (c.rateType !== "closing" && d === last) closingFromSpot.push(d);
        if (!lookup(s, a, b, "average", d)) missingAverage.push(d.slice(0, 7));
      }
    }
    let latest: string | null = null;
    for (let i = 0; i < 400 && !latest; i++) { const d = addDays(today, -i); if (lookup(s, a, b, "spot", d)?.rateDate === d) latest = d; }
    out.push({ from: a, to: b, missingSpot, closingFromSpot, missingClosing, missingAverage: [...new Set(missingAverage)], latest,
      stale: !latest || latest < addDays(today, -s.policy.maxAgeDays) });
  }
  return out;
}
