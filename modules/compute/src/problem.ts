/**
 * The problem contract `qkuber.problem.v1`: a decision problem as numbered yes/no variables, costs, cross-terms and rules,
 * in paise. It is what engines see, so it carries no names, GSTINs or document numbers: ids are numbers with a letter.
 * The map from id to ledger item stays with the caller. Nothing here imports a quantum or vendor library.
 */
import { z } from "zod";
import { IsoDate, MinorString, canonical, sha256 } from "@kuber/contracts";

export const COMPUTE_FEATURES = ["F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12", "F13", "F14", "F15", "F16", "F17", "F18"] as const;
export const COUPLING_REASONS = ["same_supplier", "same_week", "similar_entry", "same_group", "same_cause", "rule_overlap"] as const;
export const CONSTRAINT_KINDS = ["cash_floor", "excluded", "mandatory", "approval_limit", "capacity", "minimum"] as const;

const VarId = z.string().regex(/^v\d{1,6}$/);
const GroupId = z.string().regex(/^g\d{1,6}$/);
/** Level in basis points of the whole item: 10000 is all of it. */
export const Variable = z.strictObject({ id: VarId, group: GroupId.optional(), level: z.number().int().min(1).max(10_000) });
export const LinearTerm = z.strictObject({ var: VarId, weight: MinorString });
export const Coupling = z.strictObject({ a: VarId, b: VarId, weight: MinorString, reason: z.enum(COUPLING_REASONS) });
export const Constraint = z.strictObject({
  id: z.string().regex(/^c\d{1,6}$/),
  kind: z.enum(CONSTRAINT_KINDS),
  terms: z.array(z.strictObject({ var: VarId, coef: MinorString })).min(1),
  op: z.enum(["<=", "=", ">="]),
  bound: MinorString,
  hard: z.boolean(),
});
export const Scenario = z.strictObject({ seed: z.number().int().nonnegative(), week: z.number().int().min(0).max(520), receipts: MinorString, probabilityBp: z.number().int().min(0).max(10_000) });
export const EmbeddedFeature = z.strictObject({ var: VarId, name: z.string().regex(/^[a-z][a-z0-9_]{0,40}$/), raw: z.number().finite().nullable(), scaleId: z.string().regex(/^[a-z-]+\.v\d+$/), theta: z.number().min(0).max(Math.PI) });

export const Problem = z.strictObject({
  schema: z.literal("qkuber.problem.v1"),
  feature: z.enum(COMPUTE_FEATURES),
  snapshot: z.strictObject({ sequence: z.number().int().nonnegative(), date: IsoDate }),
  /** Paise per bucket used when amounts were rounded for engines. */
  unit: MinorString.refine((u) => BigInt(u) > 0n, "unit must be positive"),
  variables: z.array(Variable).min(1).max(100_000),
  linear: z.array(LinearTerm).default([]),
  couplings: z.array(Coupling).default([]),
  constraints: z.array(Constraint).default([]),
  scenarios: z.array(Scenario).default([]),
  features: z.array(EmbeddedFeature).default([]),
}).superRefine((p, ctx) => {
  const bad = (message: string) => ctx.addIssue({ code: "custom", message });
  const ids = new Set<string>();
  for (const v of p.variables) { if (ids.has(v.id)) bad(`variable ${v.id} is listed twice`); ids.add(v.id); }
  const known = (id: string) => { if (!ids.has(id)) bad(`unknown variable ${id}`); };
  const seenLinear = new Set<string>();
  for (const t of p.linear) { known(t.var); if (seenLinear.has(t.var)) bad(`two linear terms for ${t.var}`); seenLinear.add(t.var); }
  const seenPair = new Set<string>();
  for (const c of p.couplings) {
    known(c.a); known(c.b);
    if (Number(c.a.slice(1)) >= Number(c.b.slice(1))) bad(`coupling ${c.a},${c.b} must be in increasing order`);
    const k = `${c.a},${c.b},${c.reason}`;
    if (seenPair.has(k)) bad(`coupling ${k} is listed twice`);
    seenPair.add(k);
  }
  const seenRule = new Set<string>();
  for (const c of p.constraints) {
    if (seenRule.has(c.id)) bad(`constraint ${c.id} is listed twice`);
    seenRule.add(c.id);
    const inTerms = new Set<string>();
    for (const t of c.terms) { known(t.var); if (inTerms.has(t.var)) bad(`constraint ${c.id} names ${t.var} twice`); inTerms.add(t.var); }
  }
  for (const f of p.features) known(f.var);
});
export type Problem = z.infer<typeof Problem>;

/** Identical problems hash identically whatever order their lists were built in. */
export function problemHash(problem: Problem): string {
  const by = <T>(xs: T[]) => xs.map((x) => canonical(x)).sort();
  const { variables, linear, couplings, constraints, scenarios, features, ...head } = problem;
  return sha256(canonical({
    ...head, variables: by(variables), linear: by(linear), couplings: by(couplings),
    constraints: by(constraints.map((c) => ({ ...c, terms: by(c.terms) }))), scenarios: by(scenarios), features: by(features),
  }));
}
