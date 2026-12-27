/** Tries every answer. Only for small problems, where it proves the best one and serves as the test for other engines. */
import { check, type Answer } from "../check.ts";
import type { Problem } from "../problem.ts";

export const EXHAUSTIVE_LIMIT = 20;

export function solveExhaustive(problem: Problem): Answer {
  const n = problem.variables.length;
  if (n > EXHAUSTIVE_LIMIT) throw new RangeError(`exhaustive search takes at most ${EXHAUSTIVE_LIMIT} variables, not ${n}`);
  let best: { chosen: string[]; objective: bigint } | null = null;
  for (let mask = 0; mask < 2 ** n; mask++) {
    const chosen = problem.variables.filter((_, i) => mask & (1 << i)).map((v) => v.id);
    const v = check(problem, chosen);
    if (v.feasible && (!best || v.objective < best.objective)) best = { chosen, objective: v.objective };
  }
  return { engine: "exhaustive", chosen: best?.chosen ?? null, objective: best?.objective ?? null, optimal: true };
}
