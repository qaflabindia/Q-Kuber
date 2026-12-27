/**
 * Tax rules (FIN-TAX-01): every rate, threshold and trigger Q-Kuber applies is a versioned rule with an effective period,
 * a cited source and a reviewer other than the person who entered it. A date uses the version in force on that date;
 * with no approved rule in force, nothing is computed automatically and a review case is raised instead. Pure.
 */
import type { EventData } from "@kuber/contracts";

export type RuleData = EventData<"TaxRuleProposed">;
export interface TaxRule extends RuleData { status: "proposed" | "approved"; preparedBy: string; approvedBy: string | null; approvedAt: string | null }

/** The approved version of `kind`/`code` in force on `date`, or null (a later or earlier version never applies). */
export function ruleOn(rules: Iterable<TaxRule>, kind: "gst" | "tds", code: string, date: string): TaxRule | null {
  let best: TaxRule | null = null;
  for (const r of rules) {
    if (r.kind !== kind || r.code !== code || r.status !== "approved") continue;
    if (r.effectiveFrom > date || (r.effectiveTo !== null && r.effectiveTo < date)) continue;
    if (!best || r.effectiveFrom > best.effectiveFrom || (r.effectiveFrom === best.effectiveFrom && r.version > best.version)) best = r;
  }
  return best;
}

/** Tax on a base at basis points, rounded to the rupee as returns and challans are (Income-tax Act s.288B, CGST Rules r.46). */
export const taxAt = (base: bigint, bp: number) => ((base * BigInt(bp) + 500_000n) / 1_000_000n) * 100n;

/**
 * A starting catalogue a tax lead can propose and have reviewed. It is not legal evidence by itself (FIN-TAX-01): each
 * entry names the provision it comes from, and stays proposed until a reviewer checks it against that source.
 */
export const STARTER_RULES: Omit<RuleData, "ruleId" | "version">[] = [
  { kind: "tds", code: "194C", title: "Payments to contractors (company or firm)", rateBp: 200, rateNoPanBp: 2000, thresholdSingle: "3000000", thresholdYear: "10000000",
    trigger: "earlier_of_credit_or_payment", depositDay: 7, effectiveFrom: "2020-04-01", effectiveTo: null, source: "Income-tax Act 1961 s.194C(1), (5); s.206AA for no PAN", notes: "1% where the payee is an individual or HUF" },
  { kind: "tds", code: "194J", title: "Fees for professional services", rateBp: 1000, rateNoPanBp: 2000, thresholdSingle: null, thresholdYear: "5000000",
    trigger: "earlier_of_credit_or_payment", depositDay: 7, effectiveFrom: "2025-04-01", effectiveTo: null, source: "Income-tax Act 1961 s.194J(1)(b) as amended by Finance Act 2025; s.206AA", notes: "Threshold ₹50,000 per year from 1 April 2025" },
  { kind: "tds", code: "194I", title: "Rent of land, building or furniture", rateBp: 1000, rateNoPanBp: 2000, thresholdSingle: "5000000", thresholdYear: null,
    trigger: "earlier_of_credit_or_payment", depositDay: 7, effectiveFrom: "2025-04-01", effectiveTo: null, source: "Income-tax Act 1961 s.194-I(b) as amended by Finance Act 2025; s.206AA", notes: "₹50,000 per month or part of a month" },
  { kind: "tds", code: "194Q", title: "Purchase of goods above ₹50 lakh a year", rateBp: 10, rateNoPanBp: 500, thresholdSingle: null, thresholdYear: "500000000",
    trigger: "earlier_of_credit_or_payment", depositDay: 7, effectiveFrom: "2021-07-01", effectiveTo: null, source: "Income-tax Act 1961 s.194Q; s.206AA", notes: "Only on the amount above ₹50 lakh in the year; buyer turnover above ₹10 crore" },
  { kind: "gst", code: "ITC-180", title: "Input credit reversed when the supplier is unpaid after 180 days", rateBp: 10_000, rateNoPanBp: null, thresholdSingle: null, thresholdYear: null,
    trigger: "payment", depositDay: null, effectiveFrom: "2017-07-01", effectiveTo: null, source: "CGST Act 2017 s.16(2) second proviso; CGST Rules 2017 r.37", notes: "Re-availed when the supplier is paid" },
  { kind: "gst", code: "GSTR-3B", title: "Monthly summary return and payment", rateBp: 0, rateNoPanBp: null, thresholdSingle: null, thresholdYear: null,
    trigger: "supply", depositDay: 20, effectiveFrom: "2017-07-01", effectiveTo: null, source: "CGST Act 2017 s.39(1); CGST Rules 2017 r.61", notes: "Due on the 20th of the next month (22nd or 24th under QRMP by state)" },
];
