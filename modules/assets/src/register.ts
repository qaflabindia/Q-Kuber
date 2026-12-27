/**
 * The fixed asset register's arithmetic (FIN-FA-01/02), pure. Each asset's amounts come from the ledger: lines on
 * cost (BS.ppe), capital work-in-progress (BS.capital_wip), accumulated depreciation and accumulated impairment
 * accounts that carry the asset's id in the `asset` dimension. The register's own events (policy, availability,
 * estimates, disposals) say how to depreciate them. Depreciation is monthly, in whole months:
 *
 *   - it starts in the month the asset is available for use when that is the 1st, else the month after, and never
 *     for capital work-in-progress;
 *   - straight line: (carrying amount − residual) / months remaining, so a change in estimate or an impairment is
 *     spread over the remaining life (prospectively) and the last month lands exactly on the residual value;
 *   - written down value: the annual rate on the carrying amount, a twelfth a month, never below the residual; with
 *     no rate given it is the rate that reaches the residual at the end of the life (Companies Act Schedule II note);
 *   - a disposal leaves the remaining portion depreciating on its own carrying amount; the month of a disposal is
 *     not depreciated for the part disposed.
 */
import type { Account, EventData } from "@kuber/contracts";
import type { BookState, JournalRecord } from "@kuber/gl";

export const ASSET_DIM = "asset", DEP_MONTH_DIM = "depmonth", FA_DIM = "fa";
export const PPE = "PPE", CWIP = "CWIP", ACC_DEP = "ACCDEP", ACC_IMP = "ACCIMP", DEP_EXP = "DEPEXP", IMP_LOSS = "IMPLOSS", FA_GAIN = "FAGAIN", FA_LOSS = "FALOSS";
export type FaKind = "capitalise" | "dep" | "impair" | "impair_reversal" | "disposal";

export const isCostAccount = (a: Account | undefined) => !!a && a.taxonomyTag === "BS.ppe";
export const isCwipAccount = (a: Account | undefined) => !!a && a.taxonomyTag === "BS.capital_wip";

export const monthOf = (iso: string) => iso.slice(0, 7);
export const monthEnd = (m: string) => { const [y, n] = m.split("-").map(Number) as [number, number]; return new Date(Date.UTC(y, n, 0)).toISOString().slice(0, 10); };
export const nextMonth = (m: string) => { const [y, n] = m.split("-").map(Number) as [number, number]; return n === 12 ? `${y + 1}-01` : `${y}-${String(n + 1).padStart(2, "0")}`; };
export const prevMonth = (m: string) => { const [y, n] = m.split("-").map(Number) as [number, number]; return n === 1 ? `${y - 1}-12` : `${y}-${String(n - 1).padStart(2, "0")}`; };
/** The first month depreciated for an asset available on `on`. */
export const startMonth = (on: string) => (on.endsWith("-01") ? monthOf(on) : nextMonth(monthOf(on)));

/** Journals that count: neither reversed nor a reversal. */
export function live(s: BookState): [string, JournalRecord][] {
  const reversals = new Set<string>();
  for (const j of s.journals.values()) if (j.reversedBy) reversals.add(j.reversedBy);
  return [...s.journals].filter(([id, j]) => !j.reversedBy && !reversals.has(id));
}

export interface AssetRecord extends EventData<"AssetRegistered"> {
  registeredBy: string;
  available: { on: string; evidence: string; by: string } | null;
  estimates: EventData<"AssetEstimateChanged">[];
  transfers: EventData<"AssetTransferred">[];
  disposals: EventData<"AssetDisposed">[];
  /** Share of the asset still held, in basis points of the original (after partial disposals). */
  heldBp: number;
}

export interface AssetLedger {
  cwip: bigint; cost: bigint; accDep: bigint; accImp: bigint;
  /** Months already depreciated (YYYY-MM), from the depreciation lines' `depmonth` dimension. */
  months: Set<string>;
  lastMonth: string | null;
  /** Account each amount sits on (the cost account may be a sub-account of PPE). */
  costAccounts: Map<string, bigint>; cwipAccounts: Map<string, bigint>;
}
const emptyLedger = (): AssetLedger => ({ cwip: 0n, cost: 0n, accDep: 0n, accImp: 0n, months: new Set(), lastMonth: null, costAccounts: new Map(), cwipAccounts: new Map() });

/** Every asset's amounts up to and including `asOf`, from the ledger. Lines on asset accounts without an asset id are "unallocated". */
export function assetLedgers(s: BookState, asOf = "9999-12-31") {
  const out = new Map<string, AssetLedger>();
  const unallocated = { cwip: 0n, cost: 0n, accDep: 0n, accImp: 0n };
  const add = (m: Map<string, bigint>, k: string, v: bigint) => m.set(k, (m.get(k) ?? 0n) + v);
  for (const [, j] of live(s)) {
    if (j.txnDate > asOf) continue;
    for (const l of j.lines) {
      const a = s.accounts.get(l.accountId), amt = BigInt(l.amount), id = l.dimensions?.[ASSET_DIM];
      const kind = isCwipAccount(a) ? "cwip" : isCostAccount(a) ? "cost" : l.accountId === ACC_DEP ? "accDep" : l.accountId === ACC_IMP ? "accImp" : null;
      if (!kind) continue;
      if (!id) { unallocated[kind] += kind === "accDep" || kind === "accImp" ? -amt : amt; continue; }
      const g = out.get(id) ?? emptyLedger();
      if (kind === "cwip") { g.cwip += amt; add(g.cwipAccounts, l.accountId, amt); }
      else if (kind === "cost") { g.cost += amt; add(g.costAccounts, l.accountId, amt); }
      else if (kind === "accDep") {
        g.accDep -= amt;
        const m = l.dimensions?.[DEP_MONTH_DIM];
        if (m && amt < 0n) { g.months.add(m); if (!g.lastMonth || m > g.lastMonth) g.lastMonth = m; }
      } else g.accImp -= amt;
      out.set(id, g);
    }
  }
  return { ledgers: out, unallocated };
}

/** The policy in force for a month: the latest change in estimate from on or before it, else the registered policy. */
export function policyFor(a: AssetRecord, month: string) {
  const est = [...a.estimates].filter((e) => e.effectiveFrom <= month).sort((x, y) => x.effectiveFrom.localeCompare(y.effectiveFrom)).at(-1);
  const start = a.available ? startMonth(a.available.on) : null;
  if (est) return { method: est.method, from: est.effectiveFrom, lifeMonths: est.remainingLifeMonths, residual: BigInt(est.residualValue), wdvRateBp: est.wdvRateBp };
  return { method: a.method, from: start, lifeMonths: a.usefulLifeMonths, residual: BigInt(a.residualValue), wdvRateBp: a.wdvRateBp };
}

/** The annual written-down-value rate (basis points) that takes `cost` to `residual` in `months`. */
export function wdvRateFor(cost: bigint, residual: bigint, months: number) {
  if (cost <= 0n || residual <= 0n) return null;
  const r = 1 - Math.pow(Number(residual) / Number(cost), 12 / months);
  return Math.max(1, Math.min(10_000, Math.round(r * 10_000)));
}

const roundDiv = (n: bigint, d: bigint) => (n >= 0n ? (n * 2n + d) / (2n * d) : -((-n * 2n + d) / (2n * d)));

/**
 * Depreciation for `month` given the amounts before it. Returns 0 when the asset is not in use that month (CWIP,
 * not yet available, fully disposed, fully depreciated or at its residual value).
 */
export function chargeFor(a: AssetRecord, g: Pick<AssetLedger, "cost" | "accDep" | "accImp" | "months">, month: string): { amount: bigint; reason: string | null } {
  if (!a.available) return { amount: 0n, reason: "not yet available for use (capital work-in-progress is not depreciated)" };
  const start = startMonth(a.available.on);
  if (month < start) return { amount: 0n, reason: `depreciation starts in ${start}` };
  if (a.heldBp <= 0 || g.cost <= 0n) return { amount: 0n, reason: "disposed" };
  const p = policyFor(a, month);
  const residual = (p.residual * BigInt(a.heldBp)) / 10_000n;
  const carrying = g.cost - g.accDep - g.accImp;
  const room = carrying - residual;
  if (room <= 0n) return { amount: 0n, reason: "at its residual value" };
  const used = [...g.months].filter((m) => m >= (p.from ?? start) && m < month).length;
  const remaining = p.lifeMonths - used;
  if (remaining <= 0) return { amount: 0n, reason: "useful life ended" };
  if (p.method === "slm" || remaining === 1) return { amount: remaining === 1 ? room : roundDiv(room, BigInt(remaining)), reason: null };
  // A given rate is annual, a twelfth a month; with none, the monthly rate that reaches the residual at the end of the life.
  let amt: bigint;
  if (p.wdvRateBp) amt = roundDiv(carrying * BigInt(p.wdvRateBp), 120_000n);
  else if (residual > 0n) amt = BigInt(Math.round(Number(carrying) * (1 - Math.pow(Number(residual) / Number(carrying), 1 / remaining))));
  else return { amount: 0n, reason: "no written-down-value rate" };
  return { amount: amt > room ? room : amt, reason: null };
}

/** The months after the last one depreciated up to `period`, in order (the first month an asset is due when none yet). */
export function dueMonths(a: AssetRecord, g: AssetLedger, period: string) {
  if (!a.available) return [];
  let m = g.lastMonth ? nextMonth(g.lastMonth) : startMonth(a.available.on);
  const out: string[] = [];
  while (m <= period && out.length < 1200) { out.push(m); m = nextMonth(m); }
  return out;
}

export function status(a: AssetRecord, g: AssetLedger | undefined) {
  if (a.heldBp <= 0) return "disposed" as const;
  if (!a.available) return "cwip" as const;
  if (a.disposals.length) return "partly_disposed" as const;
  const cost = g?.cost ?? 0n, nbv = cost - (g?.accDep ?? 0n) - (g?.accImp ?? 0n);
  return cost > 0n && nbv <= (BigInt(policyFor(a, "9999-12").residual) * BigInt(a.heldBp)) / 10_000n ? ("fully_depreciated" as const) : ("in_use" as const);
}
