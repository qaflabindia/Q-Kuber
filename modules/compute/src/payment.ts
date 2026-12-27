/**
 * Which supplier bills to pay from a fixed amount of cash. The usual rule walks the bills in order and pays each one that
 * still fits. This searches the combinations instead: the most money to bills of the first tier, then of the second, then
 * of the third. It is an exact classical search (branch and bound); no quantum hardware or provider is used.
 */
import { check } from "./check.ts";

/** Bills are given in the usual rule's order. `tier` 0 is the most urgent. */
export interface Bill { id: string; amount: bigint; tier: 0 | 1 | 2 }
export interface Choice {
  usual: string[]; best: string[];
  usualByTier: [bigint, bigint, bigint]; bestByTier: [bigint, bigint, bigint];
  /** False when a search stopped at its node limit: the answer is good but not proven best. */
  proven: boolean;
}

const NODE_LIMIT = 400_000;

/** The subset with the largest total that is at most `capacity`, starting from `seed` and improving only when strictly larger. */
function fill(items: Bill[], capacity: bigint, seed: Bill[]): { chosen: Bill[]; proven: boolean } {
  const sorted = [...items].sort((a, b) => (a.amount === b.amount ? a.id.localeCompare(b.id) : a.amount > b.amount ? -1 : 1));
  const rest = new Array<bigint>(sorted.length + 1).fill(0n);
  for (let i = sorted.length - 1; i >= 0; i--) rest[i] = rest[i + 1]! + sorted[i]!.amount;
  let best = seed, total = seed.reduce((s, b) => s + b.amount, 0n), nodes = 0, proven = true;
  const path: Bill[] = [];
  const search = (i: number, sum: bigint): void => {
    if (sum > total) { best = [...path]; total = sum; }
    if (i >= sorted.length || total === capacity || sum + rest[i]! <= total || !proven) return;
    if (++nodes > NODE_LIMIT) { proven = false; return; }
    const bill = sorted[i]!;
    if (sum + bill.amount <= capacity) { path.push(bill); search(i + 1, sum + bill.amount); path.pop(); }
    search(i + 1, sum);
  };
  search(0, 0n);
  return { chosen: best, proven };
}

function greedy(bills: Bill[], capacity: bigint): Bill[] {
  let left = capacity;
  return bills.filter((b) => (b.amount <= left ? (left -= b.amount, true) : false));
}

export function choosePayments(bills: Bill[], budget: bigint): Choice {
  const cash = budget > 0n ? budget : 0n;
  const usual = greedy(bills, cash);
  const best: Bill[] = [];
  let left = cash, proven = true;
  for (const tier of [0, 1, 2] as const) {
    const items = bills.filter((b) => b.tier === tier);
    const r = fill(items, left, greedy(items, left));
    best.push(...r.chosen);
    proven &&= r.proven;
    left -= r.chosen.reduce((s, b) => s + b.amount, 0n);
  }
  const byTier = (xs: Bill[]) => ([0, 1, 2] as const).map((t) => xs.reduce((s, b) => (b.tier === t ? s + b.amount : s), 0n)) as [bigint, bigint, bigint];
  const u = byTier(usual), v = byTier(best);
  const better = v.some((x, i) => x !== u[i] && v.slice(0, i).every((y, j) => y === u[j]) && x > u[i]!);
  const answer = better ? best : usual;

  // The exact checker has the last word: an answer that spends more than the cash is never returned.
  const id = new Map(bills.map((b, i) => [b.id, `v${i + 1}`]));
  const verdict = check({ snapshot: { sequence: 0, date: "1970-01-01" }, variables: bills.map((b) => ({ id: id.get(b.id)!, level: 10_000 })), linear: [], couplings: [],
    constraints: bills.length ? [{ id: "c1", kind: "cash_floor", op: "<=", bound: cash.toString(), hard: true, terms: bills.map((b) => ({ var: id.get(b.id)!, coef: b.amount.toString() })) }] : [] },
    answer.map((b) => id.get(b.id)!));
  if (!verdict.feasible) throw new Error("payment choice broke the cash limit");

  return { usual: usual.map((b) => b.id), best: answer.map((b) => b.id), usualByTier: u, bestByTier: byTier(answer), proven };
}
