/**
 * Variance bridges (FIN-COST-02), pure. An approved model maps accounts to lines; a run takes the budget and the actual
 * of each line for a period, with the quantities the run is given, and splits the variance by fixed formulas:
 *
 *   revenue  (lines of a family share one mix; B budget, A actual, Qb and Qa quantities, Pb = B / Qb)
 *     volume      (ΣQa − ΣQb) × ΣB / ΣQb, shared by the lines in proportion to their budget
 *     mix         Qa × Pb − B − volume share         (what the change in the family's proportions did)
 *     price       A − Qa × Pb                        (what the change in price did)
 *   cost     (Qb and Qa the output the cost serves; Ib and Ia the inputs, e.g. hours or kilograms)
 *     volume      B × Qa / Qb − B                    (the budget flexed to the actual output)
 *     efficiency  Ia × B / Ib − B × Qa / Qb          (more or fewer inputs than the standard for the output)
 *     rate        A − Ia × B / Ib                    (paying more or less per input)
 *     without inputs, the difference between the actual and the flexed budget is "other" (spending)
 *   no quantities, or no budget quantity   other = A − B
 *
 * Each line's components are rounded to the paisa and the last one takes the remainder, so they add up exactly to
 * A − B: nothing is counted twice and nothing is lost. Income and expense accounts with a budget or an actual that no
 * line maps stay visible as unmapped. Amounts are in each account's natural direction; `effect` turns them into the
 * effect on profit (revenue +, cost −), so budget profit + effects = actual profit.
 */
import { divRound } from "@kuber/contracts";

export type Component = "volume" | "mix" | "price" | "rate" | "efficiency" | "other";
export const COMPONENTS: Component[] = ["volume", "mix", "price", "rate", "efficiency", "other"];
export interface ModelLine { lineId: string; label: string; kind: "revenue" | "cost"; accounts: string[]; segment: string | null; family: string | null; unit: string | null; inputUnit: string | null }
export interface Quantities { lineId: string; budgetQty: string | null; actualQty: string | null; budgetInput: string | null; actualInput: string | null }
export interface LineAmounts { budget: bigint; actual: bigint }
export interface BridgeLine { lineId: string; label: string; kind: "revenue" | "cost"; budget: string; actual: string; variance: string; components: Record<Component, string>; effect: Record<Component, string>; notes: string[] }

const Q = 10_000n;
const qty = (q: string | null) => { if (q === null || q === "") return null; const m = /^(\d{1,15})(?:\.(\d{1,4}))?$/.exec(q); if (!m) throw new RangeError(`not a quantity: ${q}`); return BigInt(m[1]!) * Q + BigInt((m[2] ?? "").padEnd(4, "0")); };
const zero = (): Record<Component, bigint> => ({ volume: 0n, mix: 0n, price: 0n, rate: 0n, efficiency: 0n, other: 0n });

export function bridge(lines: ModelLine[], amounts: Map<string, LineAmounts>, quantities: Quantities[]) {
  const qOf = new Map(quantities.map((q) => [q.lineId, q]));
  const out = new Map<string, { c: Record<Component, bigint>; notes: string[] }>();
  const priced = (l: ModelLine) => { const q = qOf.get(l.lineId), qb = qty(q?.budgetQty ?? null), qa = qty(q?.actualQty ?? null); return qb && qb > 0n && qa !== null ? { qb, qa } : null; };

  // Revenue by family: volume on the family's total quantity at its average budget price, mix and price by line.
  const families = new Map<string, ModelLine[]>();
  for (const l of lines) {
    const a = amounts.get(l.lineId)!, c = zero(), notes: string[] = [];
    out.set(l.lineId, { c, notes });
    if (l.kind === "revenue") {
      if (priced(l)) { const f = l.family ?? `__${l.lineId}`; families.set(f, [...(families.get(f) ?? []), l]); continue; }
      c.other = a.actual - a.budget; notes.push("no budget and actual quantity: the whole variance is other");
      continue;
    }
    const q = qOf.get(l.lineId), p = priced(l);
    if (!p) { c.other = a.actual - a.budget; notes.push("no output quantities: the whole variance is other"); continue; }
    const flexed = divRound(a.budget * p.qa, p.qb);
    c.volume = flexed - a.budget;
    const ib = qty(q?.budgetInput ?? null), ia = qty(q?.actualInput ?? null);
    if (ib && ib > 0n && ia !== null) {
      const atStdRate = divRound(a.budget * ia, ib);
      c.efficiency = atStdRate - flexed;
      c.rate = a.actual - atStdRate;
    } else { c.other = a.actual - flexed; notes.push("no input quantities: rate and efficiency together are other (spending)"); }
  }
  for (const fam of families.values()) {
    const qbT = fam.reduce((t, l) => t + priced(l)!.qb, 0n), qaT = fam.reduce((t, l) => t + priced(l)!.qa, 0n);
    for (const l of fam) {
      const a = amounts.get(l.lineId)!, { qb, qa } = priced(l)!, c = out.get(l.lineId)!.c;
      const standard = divRound(a.budget * qa, qb);               // the actual quantity at the budget price
      c.volume = divRound((qaT - qbT) * a.budget, qbT);
      c.mix = standard - a.budget - c.volume;
      c.price = a.actual - standard;
      if (fam.length === 1 && c.mix !== 0n) { c.volume += c.mix; c.mix = 0n; }   // one line: no mix, only rounding
    }
  }
  const result: BridgeLine[] = lines.map((l) => {
    const a = amounts.get(l.lineId)!, { c, notes } = out.get(l.lineId)!;
    const sign = l.kind === "revenue" ? 1n : -1n;
    return { lineId: l.lineId, label: l.label, kind: l.kind, budget: a.budget.toString(), actual: a.actual.toString(), variance: (a.actual - a.budget).toString(),
      components: Object.fromEntries(COMPONENTS.map((k) => [k, c[k].toString()])) as Record<Component, string>,
      effect: Object.fromEntries(COMPONENTS.map((k) => [k, (sign * c[k]).toString()])) as Record<Component, string>, notes };
  });
  return result;
}

/** Totals of the effects on profit by component, unmapped kept apart; they add up to actual profit − budget profit. */
export function totals(lines: BridgeLine[], unmapped: { accountId: string; nature: "income" | "expense"; budget: string; actual: string }[]) {
  const t = Object.fromEntries(COMPONENTS.map((k) => [k, lines.reduce((s, l) => s + BigInt(l.effect[k]), 0n).toString()])) as Record<Component, string>;
  const un = unmapped.reduce((s, u) => s + (u.nature === "income" ? 1n : -1n) * (BigInt(u.actual) - BigInt(u.budget)), 0n);
  const profit = (f: "budget" | "actual") => lines.reduce((s, l) => s + (l.kind === "revenue" ? 1n : -1n) * BigInt(l[f]), 0n)
    + unmapped.reduce((s, u) => s + (u.nature === "income" ? 1n : -1n) * BigInt(u[f]), 0n);
  const bp = profit("budget"), ap = profit("actual");
  const explained = COMPONENTS.reduce((s, k) => s + BigInt(t[k]), 0n);
  return { components: t, unmapped: un.toString(), budgetProfit: bp.toString(), actualProfit: ap.toString(), total: (ap - bp).toString(), ties: explained + un === ap - bp };
}

const abs = (v: bigint) => (v < 0n ? -v : v);
/** Largest first; equal magnitudes keep their order (components in the order of COMPONENTS, lines in the model's). */
const byMagnitude = (a: bigint, b: bigint) => (abs(b) > abs(a) ? 1 : abs(b) < abs(a) ? -1 : 0);
export interface Explanation { explanationId: string; component: Component | "unmapped"; lineId: string | null; text: string; evidence: string | null; by: string }
/** The narrative: largest effects first; each cause marked supported (with its evidence) or a hypothesis; nothing invented. */
export function narrative(lines: BridgeLine[], t: ReturnType<typeof totals>, explanations: Explanation[], rupees: (v: bigint) => string) {
  const parts = [...COMPONENTS.map((k) => ({ k: k as Component | "unmapped", v: BigInt(t.components[k as Component]) })), { k: "unmapped" as const, v: BigInt(t.unmapped) }]
    .filter((x) => x.v !== 0n).sort((a, b) => byMagnitude(a.v, b.v));
  return parts.map(({ k, v }) => {
    const ex = explanations.filter((e) => e.component === k);
    const top = k === "unmapped" ? [] : lines.filter((l) => BigInt(l.effect[k as Component]) !== 0n).sort((a, b) => byMagnitude(BigInt(a.effect[k as Component]), BigInt(b.effect[k as Component]))).slice(0, 3);
    return { component: k, effect: v.toString(), direction: v > 0n ? "favourable" : "adverse",
      text: `${k === "unmapped" ? "Unmapped accounts" : k[0]!.toUpperCase() + k.slice(1)}: ${rupees(v)} ${v > 0n ? "favourable" : "adverse"}${top.length ? `, mostly ${top.map((l) => `${l.label} ${rupees(BigInt(l.effect[k as Component]))}`).join(", ")}` : ""}.`,
      supported: ex.filter((e) => e.evidence).map((e) => ({ text: e.text, evidence: e.evidence, by: e.by, lineId: e.lineId })),
      hypotheses: ex.filter((e) => !e.evidence).map((e) => ({ text: e.text, by: e.by, lineId: e.lineId })),
      unexplained: ex.length === 0 };
  });
}
