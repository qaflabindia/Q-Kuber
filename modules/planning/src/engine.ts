/**
 * Budgets, commitments and cost allocation, pure (FIN-PLAN-01..03, FIN-COST-01). Nothing here stores an actual: every
 * actual is read from the ledger, so a budget, a forecast or a scenario can never overwrite one.
 *
 * A plan line is keyed by account and, optionally, a segment (the value of the version's dimension, e.g. a cost
 * centre). Amounts are positive in the natural direction of the account: spend for an expense, receipts for income,
 * additions for an asset (capital expenditure).
 */
import type { Account } from "@kuber/contracts";
import type { BookState } from "@kuber/gl";

export const COMMITMENT_DIM = "commitment";
export const UNASSIGNED = "UNASSIGNED";
export interface Key { accountId: string; segment: string | null }
export const keyOf = (k: Key) => `${k.accountId}|${k.segment ?? ""}`;
export const monthOf = (iso: string) => iso.slice(0, 7);

/** The signed amount of a ledger line in the natural direction of its account (null: not a budgetable account). */
export function natural(a: Account | undefined, amount: bigint): bigint | null {
  if (!a) return null;
  if (a.nature === "expense") return amount;
  if (a.nature === "income") return -amount;
  if (a.nature === "asset" && !a.isCashLike && !a.isContra) return amount > 0n ? amount : 0n;   // additions only
  return null;
}

interface Walk { accountId: string; segment: string | null; amount: bigint; journalId: string; date: string; commitment: string | null; invoiced: boolean }
/** Every budgetable ledger line in [from, to], closing entries excluded. */
export function* ledgerLines(gl: BookState, from: string, to: string, dimension: string | null): Generator<Walk> {
  for (const [journalId, j] of gl.journals) {
    if (j.txnDate < from || j.txnDate > to || j.voucherType === "closing") continue;
    const invoiced = j.lines.some((l) => !!l.partyId && gl.accounts.get(l.accountId)?.nature === "liability" && BigInt(l.amount) < 0n);
    for (const l of j.lines) {
      const v = natural(gl.accounts.get(l.accountId), BigInt(l.amount));
      if (v === null || v === 0n) continue;
      yield { accountId: l.accountId, segment: dimension ? (l.dimensions?.[dimension] ?? null) : null, amount: v, journalId, date: j.txnDate,
        commitment: l.dimensions?.[COMMITMENT_DIM] ?? null, invoiced };
    }
  }
}

/**
 * Actual of a key: an account-level key (segment null) takes every segment of the account. On the invoiced basis only
 * supplier-invoiced journals count, so a receipt accrual neither consumes the budget nor replaces the commitment.
 */
export function actualOf(gl: BookState, k: Key, from: string, to: string, dimension: string | null, basis: "accrual" | "invoiced" = "accrual") {
  let t = 0n;
  for (const w of ledgerLines(gl, from, to, dimension)) if (w.accountId === k.accountId && (k.segment === null || w.segment === k.segment) && (basis === "accrual" || w.invoiced)) t += w.amount;
  return t;
}

/** What has been recognised against a commitment, on the budget's consumption basis. */
export function consumedOf(gl: BookState, commitmentId: string, accountId: string, basis: "accrual" | "invoiced") {
  let t = 0n;
  for (const [, j] of gl.journals) {
    if (j.voucherType === "closing") continue;
    const invoiced = j.lines.some((l) => !!l.partyId && gl.accounts.get(l.accountId)?.nature === "liability" && BigInt(l.amount) < 0n);
    if (basis === "invoiced" && !invoiced) continue;
    for (const l of j.lines) {
      if (l.accountId !== accountId || l.dimensions?.[COMMITMENT_DIM] !== commitmentId) continue;
      const v = natural(gl.accounts.get(l.accountId), BigInt(l.amount));
      if (v !== null) t += v;
    }
  }
  return t;
}

/** Largest-remainder split of `pool` paise over `weights` (decimal strings): the parts add up to the pool exactly. */
export function split(pool: bigint, weights: { id: string; weight: string }[]) {
  const scaled = weights.map((w) => ({ id: w.id, q: scale(w.weight) }));
  const total = scaled.reduce((t, w) => t + w.q, 0n);
  if (total <= 0n) return null;
  const neg = pool < 0n, p = neg ? -pool : pool;
  const parts = scaled.map((w, i) => ({ i, id: w.id, base: (p * w.q) / total, rem: (p * w.q) % total }));
  let left = p - parts.reduce((t, x) => t + x.base, 0n);
  const order = [...parts].sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.i - b.i));
  for (const x of order) { if (left <= 0n) break; x.base += 1n; left -= 1n; }
  return parts.map((x) => ({ id: x.id, amount: neg ? -x.base : x.base, residual: false }));
}
/** A non-negative decimal string as an integer scaled by 10^6. */
export function scale(s: string) {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(s.trim());
  if (!m) throw new Error(`not a non-negative number: ${s}`);
  return BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
}

export interface AllocationRule { ruleId: string; name: string; sequence: number; dimension: string; source: string; accounts: string[]; drivers: { segment: string; quantity: string }[]; basis: string; active: boolean }
export interface RuleResult { ruleId: string; name: string; source: string; ledgerPool: string; received: string; pool: string; driverTotal: string; allocations: { segment: string; amount: string; quantity: string }[] }

/**
 * FIN-COST-01: run the active rules of one dimension in sequence (step-down): a rule's pool is the period's expense on
 * its accounts carrying its source segment (UNASSIGNED: none), plus what earlier rules allocated into that source. A rule
 * whose drivers add up to zero holds the whole run: nothing is allocated rather than something wrong.
 */
export function allocate(gl: BookState, rules: AllocationRule[], from: string, to: string) {
  const held: string[] = [], results: RuleResult[] = [];
  const received = new Map<string, bigint>();
  const ordered = rules.filter((r) => r.active).sort((a, b) => a.sequence - b.sequence || a.ruleId.localeCompare(b.ruleId));
  for (const r of ordered) {
    let ledgerPool = 0n;
    for (const w of ledgerLines(gl, from, to, r.dimension)) {
      if (gl.accounts.get(w.accountId)?.nature !== "expense") continue;
      if (r.accounts.length && !r.accounts.includes(w.accountId)) continue;
      if ((w.segment ?? UNASSIGNED) === r.source) ledgerPool += w.amount;
    }
    const inbound = received.get(r.source) ?? 0n, pool = ledgerPool + inbound;
    const drivers = r.drivers.filter((d) => d.segment !== r.source);
    const total = drivers.reduce((t, d) => t + scale(d.quantity), 0n);
    const res: RuleResult = { ruleId: r.ruleId, name: r.name, source: r.source, ledgerPool: ledgerPool.toString(), received: inbound.toString(), pool: pool.toString(),
      driverTotal: fmtScaled(total), allocations: [] };
    results.push(res);
    if (pool === 0n) continue;
    if (total === 0n) { held.push(`${r.name}: the drivers add up to zero, so ${pool} paise cannot be allocated`); continue; }
    const parts = split(pool, drivers.map((d) => ({ id: d.segment, weight: d.quantity })))!;
    for (const p of parts) {
      res.allocations.push({ segment: p.id, amount: p.amount.toString(), quantity: drivers.find((d) => d.segment === p.id)!.quantity });
      received.set(p.id, (received.get(p.id) ?? 0n) + p.amount);
    }
    received.set(r.source, (received.get(r.source) ?? 0n) - inbound);
  }
  return { held, results, status: held.length ? "held" as const : "ready" as const };
}
const fmtScaled = (q: bigint) => { const s = (q % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, ""); return `${q / 1_000_000n}${s ? `.${s}` : ""}`; };

/**
 * Segment profitability (management P&L): income and direct cost by segment from the ledger, contribution, the net
 * allocations of an approved run, and the fully allocated margin. Both margins add up to the ledger's profit.
 */
export function segmentResults(gl: BookState, dimension: string, from: string, to: string, results: RuleResult[] | null) {
  const rows = new Map<string, { income: bigint; direct: bigint; allocatedIn: bigint; allocatedOut: bigint }>();
  const row = (s: string) => rows.get(s) ?? (rows.set(s, { income: 0n, direct: 0n, allocatedIn: 0n, allocatedOut: 0n }), rows.get(s)!);
  let income = 0n, expense = 0n;
  for (const w of ledgerLines(gl, from, to, dimension)) {
    const nature = gl.accounts.get(w.accountId)?.nature, s = w.segment ?? UNASSIGNED;
    if (nature === "income") { row(s).income += w.amount; income += w.amount; }
    if (nature === "expense") { row(s).direct += w.amount; expense += w.amount; }
  }
  for (const r of results ?? []) for (const a of r.allocations) {
    const amt = BigInt(a.amount);
    row(a.segment).allocatedIn += amt; row(r.source).allocatedOut += amt;
  }
  const out = [...rows.entries()].sort(([a], [b]) => (a === UNASSIGNED ? 1 : b === UNASSIGNED ? -1 : a.localeCompare(b))).map(([segment, r]) => {
    const contribution = r.income - r.direct, full = contribution - r.allocatedIn + r.allocatedOut;
    return { segment, income: r.income.toString(), directCost: r.direct.toString(), contribution: contribution.toString(), allocatedIn: r.allocatedIn.toString(),
      allocatedOut: r.allocatedOut.toString(), fullyAllocated: full.toString() };
  });
  const sum = (f: (x: (typeof out)[number]) => string) => out.reduce((t, x) => t + BigInt(f(x)), 0n);
  const profit = income - expense;
  return { rows: out, profit: profit.toString(), contribution: sum((x) => x.contribution).toString(), fullyAllocated: sum((x) => x.fullyAllocated).toString(),
    ties: sum((x) => x.contribution) === profit && sum((x) => x.fullyAllocated) === profit,
    unassigned: out.find((x) => x.segment === UNASSIGNED) ?? null };
}
