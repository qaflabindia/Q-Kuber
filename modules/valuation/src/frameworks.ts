/**
 * Fair value framework rules (AVM-001) for the supported frameworks: IFRS 13, Ind AS 113, ASC 820, FRS 102 section 2A
 * (with section 11 disclosures) and Indian AS, which has no fair value measurement standard (AS 13 governs investments).
 *
 * Classification follows the common rule of IFRS 13.73 / ASC 820-10-35-37A: a measurement takes the level of the
 * lowest-level input that is significant to it. None of these models uses a quoted price for the identical asset, so
 * Level 1 never arises; a model whose significant inputs are all observable market data is Level 2, otherwise Level 3.
 * An input counts as observable only when it is classed D1 (derived from cited data) and its source is market data (F4).
 */
import type { FairValueAssessment, ValuationMandate, ValuationRunManifest, ValuationSourceInput } from "@kuber/contracts";
import type { EngineResult } from "./engine.ts";

/** Switches that shape the computation but are not measurement inputs. */
const NOT_SIGNIFICANT = new Set(["mid_year", "equity_multiple", "iterations", "units_outstanding"]);
const TECHNIQUE = {
  dcf: "Income approach: discounted free cash flow to the firm with a terminal value",
  comparables: "Market approach: guideline public company multiples",
  simulation: "Income approach: Monte Carlo simulation of discounted free cash flow to the firm",
} as const;

export const fairValueRelevant = (m: ValuationMandate) => m.basis === "fair_value" || m.purpose === "financial_reporting";

type D = FairValueAssessment["disclosures"][number];
const provided = (reference: string, requirement: string): D => ({ reference, requirement, status: "provided" });
const action = (reference: string, requirement: string): D => ({ reference, requirement, status: "preparer_action" });

function disclosures(framework: FairValueAssessment["framework"], level: 2 | 3 | null): { standard: string; category: string; items: D[] } {
  const l3 = level === 3;
  switch (framework) {
    case "IFRS": case "IND_AS": {
      const s = framework === "IFRS" ? "IFRS 13" : "Ind AS 113";
      return { standard: `${s} Fair Value Measurement`, category: `${s}.72-90: Level ${level}`, items: [
        provided(`${s}.93(b)`, "Level of the fair value hierarchy"),
        provided(`${s}.93(d)`, l3 ? "Valuation technique, inputs and quantitative information about significant unobservable inputs" : "Valuation technique and inputs"),
        action(`${s}.93(d)`, "Any change in valuation technique since the last measurement and the reason for it"),
        ...(l3 ? [
          action(`${s}.93(e)`, "Reconciliation of opening to closing Level 3 balances (recurring measurements)"),
          action(`${s}.93(g)`, "Description of the entity's valuation processes and policies"),
          provided(`${s}.93(h)(i)`, "Narrative sensitivity to changes in significant unobservable inputs"),
        ] : []),
      ] };
    }
    case "US_GAAP":
      return { standard: "ASC 820 Fair Value Measurement", category: `ASC 820-10-35-37 to 35-57: Level ${level}`, items: [
        provided("ASC 820-10-50-2(b)", "Level of the fair value hierarchy"),
        provided("ASC 820-10-50-2(bbb)", l3 ? "Valuation technique, inputs and quantitative information about significant unobservable inputs" : "Valuation technique and inputs"),
        ...(l3 ? [
          action("ASC 820-10-50-2(c)", "Level 3 rollforward (nonpublic entities: purchases, issues and transfers only)"),
          provided("ASC 820-10-50-2(g)", "Narrative sensitivity to unobservable inputs (public business entities)"),
        ] : []),
      ] };
    case "UK_GAAP":
      return { standard: "FRS 102 section 2A Fair Value Measurement, with section 11 disclosures", category: `FRS 102 2A.1: Level ${level}`, items: [
        provided("FRS 102 11.43", "Basis for determining fair value and, for a valuation technique, the assumptions applied"),
        action("FRS 102 11.41", "Carrying amount of each category of financial asset measured at fair value"),
      ] };
    case "AS_ICAI":
      return { standard: "AS 13 Accounting for Investments (no Indian AS standard on fair value measurement)", category: "No fair value hierarchy under Indian AS", items: [
        action("AS 13", "Use as fair value for current investments carried at the lower of cost and fair value, or as evidence of an other-than-temporary decline for long-term investments carried at cost"),
        provided("AS 13", "Basis of the fair value estimate and the assumptions applied"),
      ] };
  }
}

export function assessFairValue(manifest: ValuationRunManifest, sources: ValuationSourceInput[], result: EngineResult): FairValueAssessment | null {
  const m = manifest.mandate;
  if (!fairValueRelevant(m) || m.accountingBasis === "not_applicable") return null;
  const byId = new Map(sources.map((s) => [s.sourceId, s]));
  const observableInputs: string[] = [], unobservableInputs: string[] = [];
  for (const a of manifest.assumptions) {
    if (NOT_SIGNIFICANT.has(a.key)) continue;
    const observable = a.evidenceClass === "D1" && a.sourceId !== null && byId.get(a.sourceId)?.evidenceClass === "F4";
    (observable ? observableInputs : unobservableInputs).push(a.key);
  }
  const blockers: string[] = [];
  const weak = sources.filter((s) => s.evidenceClass === "S1" || s.evidenceClass === "X1");
  if (weak.length) blockers.push(`Synthetic or disputed sources cannot support a reported fair value: ${weak.map((s) => s.title).join(", ")}.`);
  const synthetic = manifest.assumptions.filter((a) => a.evidenceClass === "S1").map((a) => a.key);
  if (synthetic.length) blockers.push(`Illustrative (S1) assumptions cannot support a reported fair value: ${synthetic.join(", ")}.`);
  if (m.unitOfAccount === "security" && manifest.assumptions.some((a) => a.key === "control_premium" && Number(a.value) > 0))
    blockers.push("A control premium is inconsistent with a single security as the unit of account (IFRS 13.69, ASC 820-10-35-36B).");
  const level = m.accountingBasis === "AS_ICAI" ? null : unobservableInputs.length ? 3 as const : 2 as const;
  const d = disclosures(m.accountingBasis, level);
  if (result.warnings.length && level === 3) d.items.push(action("Measurement review", "Address the engine's warnings in the valuation memorandum before release"));
  return { framework: m.accountingBasis, standard: d.standard, level, hierarchyCategory: d.category, technique: TECHNIQUE[manifest.method],
    observableInputs, unobservableInputs, disclosures: d.items, blockers };
}
