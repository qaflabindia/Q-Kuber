/**
 * AVM-001 numerical validation. Expected values are computed by hand (shown beside each case), not regenerated from
 * the engine, so they serve as independent parity fixtures for each model version.
 */
import { describe, expect, it } from "vitest";
import type { ValuationRunManifest } from "@kuber/contracts";
import { runModel, checkInputs, amount, quantile, generator, ENGINE_LIMIT } from "@kuber/valuation";
import { assessFairValue } from "@kuber/valuation";

const mandate = { subjectCompany: "Fixture Ltd", subjectEntityRef: "fixture", purpose: "illustrative", basis: "market_value", accountingBasis: "IND_AS",
  unitOfAccount: "operating_enterprise", securityRef: null, valuationDate: "2026-09-30", informationCutoff: "2026-09-30", currency: "INR", intendedUse: "Engine fixture" } as const;
type A = ValuationRunManifest["assumptions"][number];
const m = (key: string, value: string): A => ({ key, value, unit: "currency_units", currency: "INR", evidenceClass: "A1", sourceId: null, rationale: "Hand-computed fixture" });
const r = (key: string, value: string): A => ({ key, value, unit: "ratio", currency: null, evidenceClass: "A1", sourceId: null, rationale: "Hand-computed fixture" });
const c = (key: string, value: string): A => ({ key, value, unit: "count", currency: null, evidenceClass: "A1", sourceId: null, rationale: "Hand-computed fixture" });
const manifest = (method: ValuationRunManifest["method"], assumptions: A[], extra: Partial<ValuationRunManifest> = {}): ValuationRunManifest => ({
  schemaVersion: 1, mandate: { ...mandate }, mandateHash: "0".repeat(64), sourcePackHash: "0".repeat(64), sourceIds: [], assumptions, method,
  modelVersion: `${method}-v1`, scenarioVersion: "fixture", seed: null, ...extra });
const base = [m("fcff.1", "100"), m("fcff.2", "110"), m("fcff.3", "121"), r("discount_rate", "0.10"), r("terminal_growth", "0.02"), m("net_debt", "50")];

describe("AVM-001 DCF engine (dcf-v1)", () => {
  it("AVM-001 DCF: end-of-year discounting and a growing perpetuity match the hand calculation", () => {
    // PV of each year = 90.909091; TV = 121 × 1.02 / 0.08 = 1542.75; PV(TV) = 1542.75 / 1.331 = 1159.090909
    // EV = 272.727273 + 1159.090909 = 1431.818182; equity = EV − 50 = 1381.818182
    const x = runModel(manifest("dcf", base));
    expect(x).toMatchObject({ enterpriseValue: "1431.82", equityValue: "1381.82", perUnit: null });
    expect(x.details).toMatchObject({ terminalValue: "1542.75", presentValueOfTerminal: "1159.09", terminalMethod: "gordon_growth" });
    if (x.details.method !== "dcf") throw new Error("dcf");
    expect(x.details.periods.map((p) => p.presentValue)).toEqual(["90.91", "90.91", "90.91"]);
    expect(x.details.sensitivity).toHaveLength(9);
    expect(x.details.sensitivity.find((s) => Number(s.discountShift) === 0 && Number(s.secondShift) === 0)!.equityValue).toBe("1381.82");
    expect(x.warnings.join(" ")).toMatch(/terminal value is 81\.0%/);
    expect(Number(x.range.low)).toBeLessThan(1381.82); expect(Number(x.range.high)).toBeGreaterThan(1381.82);
  });
  it("AVM-001 DCF: mid-year convention, period-varying rates and an exit multiple", () => {
    // mid-year: each PV × √1.1 = 95.346259; 3 × 95.346259 + 1159.090909 = 1445.129686
    expect(runModel(manifest("dcf", [...base, c("mid_year", "1")])).enterpriseValue).toBe("1445.13");
    // r1 = 10%, r2 = 12%: PV1 = 90.909091, PV2 = 81.168831, TV = 102 / 0.10 = 1020, PV(TV) = 827.922078 → 1000.00
    expect(runModel(manifest("dcf", [m("fcff.1", "100"), m("fcff.2", "100"), r("discount_rate.1", "0.10"), r("discount_rate.2", "0.12"),
      r("terminal_growth", "0.02"), m("net_debt", "0")])).equityValue).toBe("1000.00");
    // exit: PV = 100 × 2.486852 = 248.685199; TV = 8 × 150 = 1200, PV = 901.577761 → 1150.262960; per unit / 10
    const exit = runModel(manifest("dcf", [m("fcff.1", "100"), m("fcff.2", "100"), m("fcff.3", "100"), r("discount_rate", "0.10"),
      r("exit_multiple", "8"), m("terminal_metric", "150"), m("net_debt", "0"), c("units_outstanding", "10")]));
    expect(exit).toMatchObject({ enterpriseValue: "1150.26", equityValue: "1150.26", perUnit: "115.03", details: { sensitivityAxis: "exit_multiple" } });
  });
  it("AVM-001 DCF: inputs are refused with every problem named, never guessed", () => {
    expect(checkInputs(manifest("dcf", [...base, r("growth", "0.1")]))).toContain("growth is not an input of the dcf model.");
    expect(checkInputs(manifest("dcf", base.filter((a) => a.key !== "fcff.2"))).join(" ")).toMatch(/without gaps/);
    expect(checkInputs(manifest("dcf", [...base.slice(0, 3), r("discount_rate", "0.10"), r("terminal_growth", "0.098"), m("net_debt", "0")])).join(" ")).toMatch(/half a percentage point/);
    expect(checkInputs(manifest("dcf", [...base, r("exit_multiple", "8"), m("terminal_metric", "1")])).join(" ")).toMatch(/not both/);
    expect(checkInputs(manifest("dcf", [...base.slice(0, 5), m("net_debt", String(ENGINE_LIMIT * 10))])).join(" ")).toMatch(/engine's range/);
    expect(checkInputs(manifest("dcf", base.map((a) => a.key === "discount_rate" ? { ...a, unit: "currency_units" as const, currency: "INR" } : a))).join(" ")).toMatch(/discount_rate must be in ratio/);
    expect(checkInputs({ ...manifest("dcf", base), mandate: { ...mandate, unitOfAccount: "security", securityRef: "eq-a" } }).join(" ")).toMatch(/units_outstanding/);
  });
});

describe("AVM-001 comparables engine (comparables-v1)", () => {
  const peers = ["6", "8", "10", "12", "14"].map((v, n) => r(`peer.p${n}`, v));
  it("AVM-001 comparables: median and quartile multiples, net debt and marketability discount", () => {
    // EV = 10 × 50 = 500; equity = 400; × (1 − 0.2) = 320. Quartiles 8 and 12 → (400 − 100) × 0.8 = 240, (600 − 100) × 0.8 = 400
    const x = runModel(manifest("comparables", [...peers, m("subject_metric", "50"), m("net_debt", "100"), r("dlom", "0.2")]));
    expect(x).toMatchObject({ enterpriseValue: "500.00", equityValue: "320.00", range: { low: "240.00", high: "400.00" },
      details: { median: "10.0000000000", lowerQuartile: "8.0000000000", upperQuartile: "12.0000000000", multipleBasis: "enterprise" } });
    // equity multiples: 10 × 50 × 1.1 control premium = 550; no enterprise value
    expect(runModel(manifest("comparables", [...peers, m("subject_metric", "50"), c("equity_multiple", "1"), r("control_premium", "0.1")])))
      .toMatchObject({ enterpriseValue: null, equityValue: "550.00" });
  });
  it("AVM-001 comparables: at least three peers and a consistent basis", () => {
    expect(checkInputs(manifest("comparables", [...peers.slice(0, 2), m("subject_metric", "50"), m("net_debt", "0")])).join(" ")).toMatch(/at least three/);
    expect(checkInputs(manifest("comparables", [...peers, m("subject_metric", "50"), c("equity_multiple", "1"), m("net_debt", "0")])).join(" ")).toMatch(/remove net_debt/);
    expect(checkInputs(manifest("comparables", [...peers, m("subject_metric", "50")])).join(" ")).toMatch(/need net_debt/);
    expect(quantile([1, 2, 3, 4], 0.25)).toBe(1.75); expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
  });
});

describe("AVM-001 simulation engine (simulation-v1)", () => {
  const sim = (sd: string, seed = 42) => manifest("simulation", [...base, c("iterations", "2000"), r("discount_rate_sd", sd), r("terminal_growth_sd", sd === "0" ? "0" : "0.003"), r("fcff_sd", sd)], { seed });
  it("AVM-001 simulation: zero uncertainty reproduces the DCF; the same seed reproduces the distribution", () => {
    const flat = runModel(sim("0"));
    expect(flat).toMatchObject({ equityValue: "1381.82", range: { low: "1381.82", high: "1381.82" }, details: { standardDeviation: "0.00", deterministicEquityValue: "1381.82" } });
    const a = runModel(sim("0.01")), b = runModel(sim("0.01")), other = runModel(sim("0.01", 7));
    expect(a).toEqual(b);
    expect(other.equityValue).not.toBe(a.equityValue);
    if (a.details.method !== "simulation") throw new Error("simulation");
    expect(Number(a.details.p5)).toBeLessThan(Number(a.details.p50)); expect(Number(a.details.p50)).toBeLessThan(Number(a.details.p95));
    expect(Math.abs(Number(a.equityValue) / 1381.82 - 1)).toBeLessThan(0.1);
  });
  it("AVM-001 simulation: needs a seed-compatible growing perpetuity and bounded iterations", () => {
    expect(checkInputs(manifest("simulation", [...base, c("iterations", "50"), r("discount_rate_sd", "0.01"), r("terminal_growth_sd", "0"), r("fcff_sd", "0")], { seed: 1 })).join(" ")).toMatch(/iterations must be at least 1000/);
    expect(checkInputs(manifest("simulation", [...base.filter((a) => a.key !== "terminal_growth"), r("exit_multiple", "8"), m("terminal_metric", "1"),
      c("iterations", "1000"), r("discount_rate_sd", "0"), r("terminal_growth_sd", "0"), r("fcff_sd", "0")], { seed: 1 })).join(" ")).toMatch(/exit_multiple is not an input/);
  });
  it("AVM-001 the generator and rounding are portable and half away from zero", () => {
    const g1 = generator(123), g2 = generator(123), xs = Array.from({ length: 1000 }, g1);
    expect(xs).toEqual(Array.from({ length: 1000 }, g2));
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true);
    expect(amount(0.125)).toBe("0.13"); expect(amount(-0.125)).toBe("-0.13"); expect(amount(-0.004)).toBe("0.00"); expect(amount(1e13)).toBe("10000000000000.00");
  });
});

describe("AVM-001 fair value framework rules", () => {
  const source = (sourceId: string, evidenceClass: "F1" | "F4") => ({ sourceId, title: `Source ${evidenceClass}`, documentRef: "doc", sourceSpan: "p. 1", declaredSha256: "a".repeat(64),
    evidenceClass, effectiveDate: "2026-09-30", publishedAt: "2026-09-30", availableAsOf: "2026-09-30" });
  const market = "11111111-1111-4111-8111-111111111111";
  const comps = (framework: "IFRS" | "IND_AS" | "US_GAAP" | "UK_GAAP" | "AS_ICAI", observable: boolean, extra: A[] = []) => {
    const peers = ["6", "8", "10"].map((v, n) => ({ ...r(`peer.p${n}`, v), ...(observable ? { evidenceClass: "D1" as const, sourceId: market } : {}) }));
    const x = manifest("comparables", [...peers, { ...m("subject_metric", "50"), ...(observable ? { evidenceClass: "D1" as const, sourceId: market } : {}) },
      { ...m("net_debt", "0"), ...(observable ? { evidenceClass: "D1" as const, sourceId: market } : {}) }, ...extra]);
    x.mandate = { ...x.mandate, basis: "fair_value", purpose: "financial_reporting", accountingBasis: framework };
    return assessFairValue(x, [source(market, "F4")], runModel(x));
  };
  it("AVM-001 Level 2 only when every significant input is observable market data; one judgemental input makes it Level 3", () => {
    expect(comps("IFRS", true)).toMatchObject({ level: 2, unobservableInputs: [] });
    const l3 = comps("IFRS", true, [r("dlom", "0.1")]);
    expect(l3).toMatchObject({ level: 3, unobservableInputs: ["dlom"] });
    expect(l3!.disclosures.map((d) => d.reference)).toEqual(expect.arrayContaining(["IFRS 13.93(b)", "IFRS 13.93(h)(i)", "IFRS 13.93(e)"]));
  });
  it("AVM-001 each framework cites its own standard; Indian AS has no hierarchy", () => {
    expect(comps("IND_AS", false)).toMatchObject({ standard: "Ind AS 113 Fair Value Measurement", level: 3 });
    expect(comps("US_GAAP", false)!.disclosures.map((d) => d.reference)).toEqual(expect.arrayContaining(["ASC 820-10-50-2(bbb)", "ASC 820-10-50-2(c)"]));
    expect(comps("UK_GAAP", false)!.disclosures.map((d) => d.reference)).toContain("FRS 102 11.43");
    expect(comps("AS_ICAI", false)).toMatchObject({ level: null, hierarchyCategory: "No fair value hierarchy under Indian AS" });
    const x = manifest("dcf", base);
    expect(assessFairValue(x, [], runModel(x))).toBeNull();
  });
  it("AVM-001 a control premium on a single security is blocked", () => {
    const x = manifest("comparables", [...["6", "8", "10"].map((v, n) => r(`peer.p${n}`, v)), m("subject_metric", "50"), c("equity_multiple", "1"), r("control_premium", "0.2"), c("units_outstanding", "100")]);
    x.mandate = { ...x.mandate, basis: "fair_value", purpose: "financial_reporting", accountingBasis: "IFRS", unitOfAccount: "security", securityRef: "eq-a" };
    expect(assessFairValue(x, [], runModel(x))!.blockers.join(" ")).toMatch(/control premium/);
  });
});
