/**
 * Deterministic valuation engines (AVM-001): discounted cash flow, trading comparables and a seeded Monte Carlo
 * simulation over the DCF. Pure functions of a frozen manifest: the same manifest gives the same result, byte for byte,
 * on the pinned runtime. Inputs are decimal strings in whole currency units; outputs are rounded once, at the end, to two
 * decimals (half away from zero). Intermediate arithmetic is IEEE double, which is ample for valuation estimates whose
 * inputs carry far less precision; amounts beyond ENGINE_LIMIT are refused rather than silently losing cents.
 */
import type { ValuationMethod, ValuationResult, ValuationRunManifest } from "@kuber/contracts";

export const ENGINE_VERSION = "kuber-valuation-engine-1.0.0";
/** 90 trillion currency units: the largest magnitude whose cents survive double arithmetic. */
export const ENGINE_LIMIT = 9e13;
export const MAX_PERIODS = 30;
export const SIMULATION_ITERATIONS = { min: 1000, max: 20000 } as const;

export class ModelInputError extends Error {
  constructor(public problems: string[]) { super(problems.join(" ")); }
}

type Unit = "currency_units" | "ratio" | "count" | "days";
interface Spec { unit: Unit; min?: number; max?: number; integer?: boolean; minExclusive?: boolean }
const RATE: Spec = { unit: "ratio", min: -0.5, max: 1 };
const MONEY: Spec = { unit: "currency_units" };
const FLAG: Spec = { unit: "count", min: 0, max: 1, integer: true };
const UNITS: Spec = { unit: "count", min: 0, minExclusive: true };
const SHARED_OPTIONAL: Record<string, Spec> = { non_operating_assets: { ...MONEY, min: 0 }, minority_interest: { ...MONEY, min: 0 }, units_outstanding: UNITS };

/** What each method accepts. Pattern keys end in ".<n>" (period) or ".<id>" (peer). Anything else is refused. */
export const INPUTS: Record<ValuationMethod, { required: string[]; optional: string[] }> = {
  dcf: { required: ["fcff.<n>", "discount_rate | discount_rate.<n>", "net_debt", "terminal_growth | exit_multiple + terminal_metric"],
    optional: ["mid_year", "non_operating_assets", "minority_interest", "units_outstanding"] },
  comparables: { required: ["subject_metric", "peer.<id> (at least 3)", "net_debt (enterprise multiples)"],
    optional: ["equity_multiple", "control_premium", "dlom", "non_operating_assets", "minority_interest", "units_outstanding"] },
  simulation: { required: ["fcff.<n>", "discount_rate | discount_rate.<n>", "net_debt", "terminal_growth", "iterations", "discount_rate_sd", "terminal_growth_sd", "fcff_sd"],
    optional: ["mid_year", "non_operating_assets", "minority_interest", "units_outstanding"] },
};

interface Parsed { values: Map<string, number>; problems: string[] }
function parse(manifest: Pick<ValuationRunManifest, "assumptions" | "method">): Parsed {
  const values = new Map<string, number>(), problems: string[] = [];
  const fixed: Record<string, Spec> = { net_debt: MONEY, ...SHARED_OPTIONAL };
  if (manifest.method === "comparables") Object.assign(fixed, { subject_metric: { ...MONEY, min: 0, minExclusive: true }, equity_multiple: FLAG,
    control_premium: { unit: "ratio", min: 0, max: 1 }, dlom: { unit: "ratio", min: 0, max: 0.6 } });
  else Object.assign(fixed, { discount_rate: RATE, terminal_growth: { unit: "ratio", min: -0.05, max: 0.1 }, mid_year: FLAG });
  if (manifest.method === "dcf") Object.assign(fixed, { exit_multiple: { unit: "ratio", min: 0, minExclusive: true, max: 100 }, terminal_metric: { ...MONEY, min: 0, minExclusive: true } });
  if (manifest.method === "simulation") Object.assign(fixed, { iterations: { unit: "count", integer: true, min: SIMULATION_ITERATIONS.min, max: SIMULATION_ITERATIONS.max },
    discount_rate_sd: { unit: "ratio", min: 0, max: 0.1 }, terminal_growth_sd: { unit: "ratio", min: 0, max: 0.05 }, fcff_sd: { unit: "ratio", min: 0, max: 1 } });
  for (const a of manifest.assumptions) {
    let spec = fixed[a.key];
    const period = /^(fcff|discount_rate)\.(\d{1,2})$/.exec(a.key);
    if (!spec && period && manifest.method !== "comparables") spec = period[1] === "fcff" ? MONEY : RATE;
    if (!spec && manifest.method === "comparables" && /^peer\.[A-Za-z0-9_\-]{1,60}$/.test(a.key)) spec = { unit: "ratio", min: 0, minExclusive: true, max: 1000 };
    if (!spec) { problems.push(`${a.key} is not an input of the ${manifest.method} model.`); continue; }
    const v = Number(a.value);
    if (a.unit !== spec.unit) problems.push(`${a.key} must be in ${spec.unit.replace("_", " ")}.`);
    else if (!Number.isFinite(v)) problems.push(`${a.key} is not a number.`);
    else if (spec.unit === "currency_units" && Math.abs(v) > ENGINE_LIMIT) problems.push(`${a.key} exceeds the engine's range of ${ENGINE_LIMIT} currency units.`);
    else if (spec.integer && !Number.isInteger(v)) problems.push(`${a.key} must be a whole number.`);
    else if (spec.min !== undefined && (spec.minExclusive ? v <= spec.min : v < spec.min)) problems.push(`${a.key} must be ${spec.minExclusive ? "above" : "at least"} ${spec.min}.`);
    else if (spec.max !== undefined && v > spec.max) problems.push(`${a.key} must be at most ${spec.max}.`);
    values.set(a.key, v);
  }
  return { values, problems };
}

/** Periodic series fcff.1..fcff.N must be contiguous; returns [] (with problems) when not. */
function series(p: Parsed, prefix: string, required: boolean): number[] {
  const ns = [...p.values.keys()].map((k) => new RegExp(`^${prefix}\\.(\\d{1,2})$`).exec(k)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b);
  if (!ns.length) { if (required) p.problems.push(`Provide ${prefix}.1 to ${prefix}.N, one per forecast year.`); return []; }
  if (ns.some((n, i) => n !== i + 1)) { p.problems.push(`${prefix} periods must run 1, 2, 3, ... without gaps.`); return []; }
  if (ns.length > MAX_PERIODS) { p.problems.push(`At most ${MAX_PERIODS} forecast years.`); return []; }
  return ns.map((n) => p.values.get(`${prefix}.${n}`)!);
}

interface DcfInputs {
  cashFlows: number[]; rates: number[]; midYear: boolean; netDebt: number; nonOperating: number; minority: number; units: number | null;
  terminal: { kind: "gordon_growth"; growth: number } | { kind: "exit_multiple"; multiple: number; metric: number };
}
function dcfInputs(p: Parsed, allowExit: boolean): DcfInputs | null {
  const cashFlows = series(p, "fcff", true), periodRates = series(p, "discount_rate", false), flat = p.values.get("discount_rate");
  if (periodRates.length && flat !== undefined) p.problems.push("Use either discount_rate or discount_rate.1..N, not both.");
  if (!periodRates.length && flat === undefined) p.problems.push("Provide discount_rate (or discount_rate.1..N).");
  if (periodRates.length && periodRates.length !== cashFlows.length) p.problems.push("Provide one discount_rate.<n> for every fcff.<n>.");
  const g = p.values.get("terminal_growth"), m = p.values.get("exit_multiple"), metric = p.values.get("terminal_metric");
  const exit = m !== undefined || metric !== undefined;
  if (!allowExit && exit) p.problems.push("The simulation model uses the growing-perpetuity terminal value only.");
  if (g !== undefined && exit) p.problems.push("Use either terminal_growth or exit_multiple with terminal_metric, not both.");
  if (g === undefined && !exit) p.problems.push("Provide terminal_growth, or exit_multiple with terminal_metric.");
  if (exit && (m === undefined || metric === undefined)) p.problems.push("exit_multiple and terminal_metric go together.");
  if (!p.values.has("net_debt")) p.problems.push("Provide net_debt (negative for net cash).");
  if (p.problems.length || !cashFlows.length) return null;
  const rates = periodRates.length ? periodRates : cashFlows.map(() => flat!);
  if (g !== undefined && rates.at(-1)! - g < 0.005) { p.problems.push("terminal_growth must be at least half a percentage point below the final discount rate."); return null; }
  return { cashFlows, rates, midYear: p.values.get("mid_year") === 1, netDebt: p.values.get("net_debt")!,
    nonOperating: p.values.get("non_operating_assets") ?? 0, minority: p.values.get("minority_interest") ?? 0, units: p.values.get("units_outstanding") ?? null,
    terminal: g !== undefined ? { kind: "gordon_growth", growth: g } : { kind: "exit_multiple", multiple: m!, metric: metric! } };
}

/** The DCF arithmetic. `shift` moves every period's discount rate; `second` moves growth or the exit multiple. */
function dcfCore(i: DcfInputs, shift = 0, second = 0, cashScale = 1) {
  let cumulative = 1;
  const periods = i.cashFlows.map((cf, n) => {
    const r = i.rates[n]! + shift;
    cumulative /= 1 + r;
    const factor = i.midYear ? cumulative * Math.sqrt(1 + r) : cumulative;
    return { period: n + 1, cashFlow: cf * cashScale, rate: r, factor, pv: cf * cashScale * factor };
  });
  const last = i.cashFlows.at(-1)! * cashScale, rT = i.rates.at(-1)! + shift;
  let tv: number;
  if (i.terminal.kind === "gordon_growth") {
    const g = i.terminal.growth + second;
    if (rT - g < 0.005) return null;
    tv = last * (1 + g) / (rT - g);
  } else {
    const multiple = i.terminal.multiple + second;
    if (multiple <= 0) return null;
    tv = multiple * i.terminal.metric * cashScale;
  }
  const pvTv = tv * cumulative, operating = periods.reduce((s, x) => s + x.pv, 0) + pvTv;
  const ev = operating + i.nonOperating, equity = ev - i.netDebt - i.minority;
  return { periods, tv, pvTv, operating, ev, equity };
}

// ------------------------------------------------------------------ formatting
/** Two decimals, half away from zero. */
export function amount(x: number): string {
  if (!Number.isFinite(x)) throw new ModelInputError(["The model produced a non-finite value; check the inputs."]);
  const cents = Math.round(Math.abs(x) * 100), sign = x < 0 && cents !== 0 ? "-" : "";
  return `${sign}${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}
export const ratio = (x: number) => (Object.is(x, -0) ? 0 : x).toFixed(10);
const perUnit = (equity: number, units: number | null) => (units ? amount(equity / units) : null);

/** Type 7 (linear interpolation) quantile of a sorted array. */
export function quantile(sorted: number[], p: number): number {
  const h = (sorted.length - 1) * p, lo = Math.floor(h);
  return lo + 1 < sorted.length ? sorted[lo]! + (h - lo) * (sorted[lo + 1]! - sorted[lo]!) : sorted[lo]!;
}

/** xoshiro128** seeded through splitmix32: a small, well-tested, portable 32-bit generator. */
export function generator(seed: number): () => number {
  let s = seed >>> 0;
  const split = () => {
    s = (s + 0x9e3779b9) >>> 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };
  let a = split(), b = split(), c = split(), d = split();
  const rotl = (x: number, k: number) => ((x << k) | (x >>> (32 - k))) >>> 0;
  return () => {
    const result = Math.imul(rotl(Math.imul(b, 5) >>> 0, 7), 9) >>> 0, t = (b << 9) >>> 0;
    c ^= a; d ^= b; b ^= c; a ^= d; c ^= t; d = rotl(d, 11);
    a >>>= 0; b >>>= 0; c >>>= 0;
    return result / 4294967296;
  };
}
function normal(next: () => number): () => number {
  let spare: number | null = null;
  return () => {
    if (spare !== null) { const v = spare; spare = null; return v; }
    const u1 = 1 - next(), u2 = next(), r = Math.sqrt(-2 * Math.log(u1));
    spare = r * Math.sin(2 * Math.PI * u2);
    return r * Math.cos(2 * Math.PI * u2);
  };
}

// ------------------------------------------------------------------ models
export type EngineResult = Omit<ValuationResult, "fairValue">;

function dcf(i: DcfInputs, currency: string): EngineResult {
  const base = dcfCore(i)!, warnings: string[] = [];
  const axis = i.terminal.kind === "gordon_growth" ? "terminal_growth" as const : "exit_multiple" as const;
  const secondSteps = axis === "terminal_growth" ? [-0.005, 0, 0.005] : [-1, 0, 1];
  const sensitivity = [-0.01, 0, 0.01].flatMap((ds) => secondSteps.map((ss) => {
    const c = dcfCore(i, ds, ss);
    return { discountShift: ratio(ds), secondShift: ratio(ss), equityValue: c ? amount(c.equity) : null };
  }));
  const share = base.pvTv / base.operating;
  if (share > 0.75) warnings.push(`The terminal value is ${(share * 100).toFixed(1)}% of operating value; the result rests mostly on the terminal assumptions.`);
  if (i.terminal.kind === "gordon_growth" && i.terminal.growth > 0.05) warnings.push("Terminal growth above 5% exceeds long-run nominal growth in most economies.");
  if (base.equity < 0) warnings.push("Net debt exceeds enterprise value: equity is negative before any option value.");
  const values = sensitivity.map((s) => s.equityValue).filter((v): v is string => v !== null).map(Number);
  return {
    method: "dcf", currency, enterpriseValue: amount(base.ev), equityValue: amount(base.equity), perUnit: perUnit(base.equity, i.units),
    range: { low: amount(Math.min(...values)), high: amount(Math.max(...values)), basis: `Discount rate ±1 pt and ${axis === "terminal_growth" ? "terminal growth ±0.5 pt" : "exit multiple ±1.0x"}` },
    details: { method: "dcf", periods: base.periods.map((x) => ({ period: x.period, cashFlow: amount(x.cashFlow), discountRate: ratio(x.rate), discountFactor: ratio(x.factor), presentValue: amount(x.pv) })),
      terminalMethod: i.terminal.kind, terminalValue: amount(base.tv), presentValueOfTerminal: amount(base.pvTv), terminalShare: ratio(share), midYear: i.midYear,
      sensitivity, sensitivityAxis: axis },
    warnings,
  };
}

function comparables(p: Parsed, currency: string): EngineResult | null {
  const peers = [...p.values.entries()].filter(([k]) => k.startsWith("peer.")).map(([k, v]) => ({ id: k.slice(5), multiple: v }))
    .sort((a, b) => a.multiple - b.multiple || (a.id < b.id ? -1 : 1));
  const metric = p.values.get("subject_metric"), equityBasis = p.values.get("equity_multiple") === 1, netDebt = p.values.get("net_debt");
  if (peers.length < 3) p.problems.push("Provide at least three peer multiples (peer.<id>).");
  if (metric === undefined) p.problems.push("Provide subject_metric, the subject's measure the multiples apply to.");
  if (!equityBasis && netDebt === undefined) p.problems.push("Enterprise multiples need net_debt to reach equity (negative for net cash).");
  if (equityBasis && netDebt !== undefined) p.problems.push("Equity multiples already value equity; remove net_debt.");
  if (p.problems.length) return null;
  const sorted = peers.map((x) => x.multiple), q1 = quantile(sorted, 0.25), med = quantile(sorted, 0.5), q3 = quantile(sorted, 0.75);
  const cp = p.values.get("control_premium") ?? 0, dlom = p.values.get("dlom") ?? 0;
  const nonOp = p.values.get("non_operating_assets") ?? 0, minority = p.values.get("minority_interest") ?? 0, units = p.values.get("units_outstanding") ?? null;
  const at = (m: number) => {
    const ev = equityBasis ? null : m * metric!;
    const equityBefore = ev === null ? m * metric! : ev + nonOp - netDebt! - minority;
    return { ev, equity: equityBefore * (1 + cp) * (1 - dlom) };
  };
  const mid = at(med), lo = at(q1), hi = at(q3), warnings: string[] = [];
  if (peers.length < 5) warnings.push("Fewer than five peers: the median is sensitive to any one company.");
  if (q1 > 0 && q3 / q1 > 2) warnings.push("The interquartile range of peer multiples is wide (upper quartile more than twice the lower); review peer comparability.");
  if (dlom > 0.35) warnings.push("A marketability discount above 35% needs specific support (restriction period, volatility, put rights).");
  if (mid.equity < 0) warnings.push("Net debt exceeds the indicated enterprise value: equity is negative.");
  return {
    method: "comparables", currency, enterpriseValue: mid.ev === null ? null : amount(mid.ev), equityValue: amount(mid.equity), perUnit: perUnit(mid.equity, units),
    range: { low: amount(Math.min(lo.equity, hi.equity)), high: amount(Math.max(lo.equity, hi.equity)), basis: "Lower to upper quartile of peer multiples" },
    details: { method: "comparables", peers: peers.map((x) => ({ id: x.id, multiple: ratio(x.multiple) })), lowerQuartile: ratio(q1), median: ratio(med), upperQuartile: ratio(q3),
      subjectMetric: amount(metric!), multipleBasis: equityBasis ? "equity" : "enterprise", controlPremium: ratio(cp), discountForLackOfMarketability: ratio(dlom) },
    warnings,
  };
}

function simulation(i: DcfInputs, p: Parsed, seed: number, currency: string): EngineResult {
  const iterations = p.values.get("iterations")!, sdR = p.values.get("discount_rate_sd")!, sdG = p.values.get("terminal_growth_sd")!, sdF = p.values.get("fcff_sd")!;
  const z = normal(generator(seed)), equities: number[] = [], evs: number[] = [];
  let rejected = 0;
  const g0 = (i.terminal as { growth: number }).growth;
  while (equities.length < iterations) {
    const shift = sdR * z(), dg = sdG * z(), scale = Math.exp(sdF * z() - (sdF * sdF) / 2);
    const minRate = Math.min(...i.rates) + shift;
    const c = minRate > -0.5 ? dcfCore(i, shift, dg, scale) : null;
    if (!c) {
      if (++rejected > iterations) throw new ModelInputError(["Most simulated draws put terminal growth at or above the discount rate; reduce the standard deviations."]);
      continue;
    }
    equities.push(c.equity); evs.push(c.ev);
  }
  const mean = equities.reduce((s, x) => s + x, 0) / iterations, meanEv = evs.reduce((s, x) => s + x, 0) / iterations;
  const sd = Math.sqrt(equities.reduce((s, x) => s + (x - mean) ** 2, 0) / (iterations - 1));
  const sorted = [...equities].sort((a, b) => a - b), base = dcfCore(i)!, warnings: string[] = [];
  if (rejected / (iterations + rejected) > 0.05) warnings.push(`${rejected} draws were redrawn because terminal growth came within half a point of the discount rate; the distribution is truncated.`);
  if (sd / Math.abs(mean || 1) > 0.5) warnings.push("The coefficient of variation exceeds 50%: the point estimate carries wide uncertainty.");
  return {
    method: "simulation", currency, enterpriseValue: amount(meanEv), equityValue: amount(mean), perUnit: perUnit(mean, i.units),
    range: { low: amount(quantile(sorted, 0.05)), high: amount(quantile(sorted, 0.95)), basis: "5th to 95th percentile of simulated equity values" },
    details: { method: "simulation", iterations, rejectedDraws: rejected, deterministicEquityValue: amount(base.equity), mean: amount(mean), standardDeviation: amount(sd),
      p5: amount(quantile(sorted, 0.05)), p50: amount(quantile(sorted, 0.5)), p95: amount(quantile(sorted, 0.95)) },
    warnings,
  };
}

/** Checks a manifest's inputs against its model without computing; used when inputs are frozen. */
export function checkInputs(manifest: Pick<ValuationRunManifest, "assumptions" | "method" | "mandate" | "seed">): string[] {
  const p = parse(manifest);
  if (manifest.method === "comparables") comparablesCheck(p);
  else dcfInputs(p, manifest.method === "dcf");
  if (manifest.mandate.unitOfAccount === "security" && !p.values.has("units_outstanding")) p.problems.push("Valuing a security needs units_outstanding for its class.");
  return p.problems;
}
function comparablesCheck(p: Parsed) { comparables(p, "XXX"); }

/** Runs the manifest's model. Throws ModelInputError listing every problem. */
export function runModel(manifest: ValuationRunManifest): EngineResult {
  const problems = checkInputs(manifest);
  if (problems.length) throw new ModelInputError(problems);
  const p = parse(manifest), currency = manifest.mandate.currency;
  if (manifest.method === "comparables") return comparables(p, currency)!;
  const inputs = dcfInputs(p, manifest.method === "dcf")!;
  return manifest.method === "dcf" ? dcf(inputs, currency) : simulation(inputs, p, manifest.seed!, currency);
}
