/**
 * The exact checker. It decides whether an answer keeps every hard rule, in whole paise, and what it costs. It imports no
 * engine: an engine proposes, this decides. Pass the rules with exact amounts, not the rounded ones an engine was given.
 */
import type { Problem } from "./problem.ts";

export interface Violation { rule: string; kind: string; hard: boolean; by: bigint }
export interface Verdict { feasible: boolean; objective: bigint; violations: Violation[] }
export type Rules = Pick<Problem, "snapshot" | "variables" | "linear" | "couplings" | "constraints">;

/** `chosen` lists the variables set to yes. `ledger` is the ledger's position now, to refuse a stale answer. */
export function check(rules: Rules, chosen: readonly string[], ledger?: { sequence: number }): Verdict {
  const violations: Violation[] = [];
  const known = new Map(rules.variables.map((v) => [v.id, v]));
  const set = new Set<string>();
  for (const id of chosen) {
    if (!known.has(id)) violations.push({ rule: id, kind: "unknown_variable", hard: true, by: 1n });
    else if (set.has(id)) violations.push({ rule: id, kind: "duplicate", hard: true, by: 1n });
    set.add(id);
  }
  const perGroup = new Map<string, number>();
  for (const id of set) { const g = known.get(id)?.group; if (g) perGroup.set(g, (perGroup.get(g) ?? 0) + 1); }
  for (const [g, n] of perGroup) if (n > 1) violations.push({ rule: g, kind: "one_level_per_item", hard: true, by: BigInt(n - 1) });
  if (ledger && ledger.sequence !== rules.snapshot.sequence) violations.push({ rule: "snapshot", kind: "stale", hard: true, by: 1n });

  for (const c of rules.constraints) {
    const by = breach(c.terms.reduce((s, t) => (set.has(t.var) ? s + BigInt(t.coef) : s), 0n), c.op, BigInt(c.bound));
    if (by > 0n) violations.push({ rule: c.id, kind: c.kind, hard: c.hard, by });
  }
  let objective = 0n;
  for (const t of rules.linear) if (set.has(t.var)) objective += BigInt(t.weight);
  for (const q of rules.couplings) if (set.has(q.a) && set.has(q.b)) objective += BigInt(q.weight);
  return { feasible: violations.every((v) => !v.hard), objective, violations };
}

/** How far a total is on the wrong side of a bound. */
export function breach(total: bigint, op: "<=" | "=" | ">=", bound: bigint): bigint {
  const over = total - bound;
  if (op === "<=") return over > 0n ? over : 0n;
  if (op === ">=") return over < 0n ? -over : 0n;
  return over < 0n ? -over : over;
}

/** An engine's answer. `chosen` is null when the engine found nothing that keeps the hard rules. */
export interface Answer { engine: string; chosen: string[] | null; objective: bigint | null; optimal: boolean }
