/**
 * Simulated annealing, seeded so a run can be repeated. A heuristic: it never claims its answer is the best. Penalties only
 * steer the search; an answer is kept only if the exact checker accepts it.
 */
import { breach, check, type Answer } from "../check.ts";
import type { Problem } from "../problem.ts";

export interface AnnealOptions { seed: number; restarts?: number; sweeps?: number }

/** mulberry32: small, fast, repeatable. Not for secrets. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function solveAnnealing(problem: Problem, { seed, restarts = 20, sweeps = 400 }: AnnealOptions): Answer {
  const rand = random(seed);
  const vars = problem.variables;
  const scale = 1 + [...problem.linear, ...problem.couplings].reduce((s, t) => s + Math.abs(Number(t.weight)), 0);
  const rules = problem.constraints.filter((c) => c.hard).map((c) => ({ ...c, size: Math.max(1, ...c.terms.map((t) => Math.abs(Number(t.coef)))) }));
  const groups = new Map<string, string[]>();
  for (const v of vars) if (v.group) groups.set(v.group, [...(groups.get(v.group) ?? []), v.id]);

  const energy = (set: Set<string>): number => {
    let e = 0;
    for (const t of problem.linear) if (set.has(t.var)) e += Number(t.weight);
    for (const q of problem.couplings) if (set.has(q.a) && set.has(q.b)) e += Number(q.weight);
    for (const c of rules) {
      const by = breach(c.terms.reduce((s, t) => (set.has(t.var) ? s + BigInt(t.coef) : s), 0n), c.op, BigInt(c.bound));
      if (by > 0n) e += scale * (1 + Number(by) / c.size);
    }
    return e;
  };

  let best: { chosen: string[]; objective: bigint } | null = null;
  const keep = (set: Set<string>) => {
    const chosen = vars.filter((v) => set.has(v.id)).map((v) => v.id);
    const v = check(problem, chosen);
    if (v.feasible && (!best || v.objective < best.objective)) best = { chosen, objective: v.objective };
  };

  for (let r = 0; r < restarts; r++) {
    let set = new Set<string>();
    let e = energy(set);
    keep(set);
    const hot = scale * 2, cold = scale / 1e6;
    for (let s = 0; s < sweeps; s++) {
      const temperature = hot * (cold / hot) ** (s / Math.max(1, sweeps - 1));
      for (let k = 0; k < vars.length; k++) {
        const v = vars[Math.floor(rand() * vars.length)]!;
        const next = new Set(set);
        if (next.has(v.id)) next.delete(v.id);
        else {
          for (const other of v.group ? groups.get(v.group)! : []) next.delete(other);
          next.add(v.id);
        }
        const f = energy(next);
        if (f <= e || rand() < Math.exp((e - f) / temperature)) { set = next; e = f; keep(set); }
      }
    }
  }
  const found = best as { chosen: string[]; objective: bigint } | null;
  return { engine: "annealing", chosen: found?.chosen ?? null, objective: found?.objective ?? null, optimal: false };
}
