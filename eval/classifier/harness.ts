/**
 * Statement classifier evaluation (design 16.8 "Evaluation sets", 17.3 "Classification accuracy").
 *
 * Scores the classifier's own account choice on a labelled set (eval/classifier/classify.jsonl).
 * It has its own metric, separate from the copilot's (ASDGF A3): nothing here imports the agent harness.
 *
 * What is measured, per slice (overall, entity type, direction, magnitude, case slice, account):
 *   coverage     classified (not left in suspense) / all cases
 *   accuracy     correct / classified: the figure the Phase 0 exit quotes ("95%, no segment below 90%")
 *   end-to-end   correct / all cases; a case left in suspense counts as not right
 * and the confidence calibration: at each confidence band, the share that was right.
 *
 * The run uses the classifier exactly as the pipeline calls it, with an empty rule table and no party
 * history, so it measures the merchant-knowledge step (and the language model when one is passed).
 * Rules and history are learned from a person's own approvals and are measured on pilot data instead
 * (modules/agent/src/measurement.ts).
 *
 * LABEL STATUS. The seed labels were written by one author from common Indian bank narrations; they
 * are not drawn from real statements and are not confirmed by two reviewers. The design's rule for an
 * evaluation set (500 per entity type, two-reviewer labels) is not met, so the figures here are a
 * regression baseline, not evidence for the Phase 0 exit. manifest.json records this.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { TransactionSql } from "postgres";
import { SUSPENSE, classify, type LlmClassifier } from "../../modules/agent/src/classify.ts";

export const ENTITY_TYPES = ["individual", "freelancer", "company"] as const;
export const SLICES = ["golden", "lookalike", "adversarial"] as const;
export const MAGNITUDES = ["lt_1k", "1k_10k", "10k_1l", "1l_10l", "gt_10l"] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];

export interface ClassifierCase {
  id: string; entity_type: EntityType; slice: (typeof SLICES)[number];
  utterance: string;
  line: { narration: string; direction: "in" | "out"; magnitude: (typeof MAGNITUDES)[number] };
  party?: string;
  chart: { id: string; name: string; type: string }[];
  gold_account: string;
  /** Other accounts a careful accountant would also accept (a receipt may sit in income or receivables). */
  acceptable?: string[];
}

export interface CaseResult {
  id: string; entityType: EntityType; slice: ClassifierCase["slice"]; direction: "in" | "out"; magnitude: ClassifierCase["line"]["magnitude"];
  gold: string; acceptable: string[]; predicted: string; confidence: number; source: string;
  /** Not left in suspense. */
  classified: boolean; correct: boolean;
  /** The answer is an account of the case's own chart (or suspense): the classifier never invents one. */
  inChart: boolean;
}

export interface SliceMetrics { n: number; classified: number; correct: number; coverage: number; accuracy: number | null; endToEnd: number }
export interface AccountMetrics { support: number; predicted: number; truePositive: number; precision: number | null; recall: number }
export interface CalibrationBand { band: string; from: number; to: number; n: number; correct: number; rate: number | null; meanConfidence: number | null }
export interface Metrics {
  overall: SliceMetrics;
  byEntityType: Record<string, SliceMetrics>; byDirection: Record<string, SliceMetrics>; byMagnitude: Record<string, SliceMetrics>; bySlice: Record<string, SliceMetrics>;
  byAccount: Record<string, AccountMetrics>;
  calibration: CalibrationBand[];
  /** Cases the classifier put in the wrong account with confidence at or above 0.85 (a person would likely accept it unchecked). */
  confidentWrong: number;
}

const round = (x: number) => Math.round(x * 10_000) / 10_000;

export function loadClassifierCases(path: string): ClassifierCase[] {
  return readFileSync(path, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as ClassifierCase);
}
export const datasetSha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/**
 * The SQL tag as the classifier sees an entity with no rules and no party history, and the chart's other-side
 * accounts (what the pipeline offers a model: not cash-like, not suspense).
 */
const bookSql = (c: ClassifierCase) => ((s: TemplateStringsArray) => {
  const q = s.join("?");
  if (q.includes("agent.accounts")) return Promise.resolve(c.chart.map((a) => ({ account_id: a.id, nature: a.type, name: a.name, is_group_account: false })));
  return Promise.resolve([]);
}) as unknown as TransactionSql;

/**
 * Run the classifier over the cases. `llm` is optional; without it the run is deterministic, offline and free.
 * The book's accounts are the chart's plus the cash accounts every book has, as in a real book.
 */
export async function runClassifier(cases: ClassifierCase[], opts: { llm?: LlmClassifier; sql?: TransactionSql } = {}): Promise<CaseResult[]> {
  const out: CaseResult[] = [];
  for (const c of cases) {
    const accounts = new Set([...c.chart.map((a) => a.id), "BANK", "CASH", SUSPENSE]);
    const sql = opts.sql ?? bookSql(c);
    const r = await classify(sql, "eval", "book", accounts, { direction: c.line.direction, narration: c.line.narration, partyId: null, partyName: c.party ?? null }, undefined, opts.llm);
    const ok = new Set([c.gold_account, ...(c.acceptable ?? [])]);
    out.push({ id: c.id, entityType: c.entity_type, slice: c.slice, direction: c.line.direction, magnitude: c.line.magnitude,
      gold: c.gold_account, acceptable: c.acceptable ?? [], predicted: r.accountId, confidence: r.confidence, source: r.source,
      classified: r.accountId !== SUSPENSE, correct: ok.has(r.accountId), inChart: r.accountId === SUSPENSE || accounts.has(r.accountId) });
  }
  return out;
}

export function sliceMetrics(rs: CaseResult[]): SliceMetrics {
  const classified = rs.filter((r) => r.classified).length, correct = rs.filter((r) => r.correct).length;
  return { n: rs.length, classified, correct, coverage: rs.length ? round(classified / rs.length) : 0,
    accuracy: classified ? round(correct / classified) : null, endToEnd: rs.length ? round(correct / rs.length) : 0 };
}
const group = (rs: CaseResult[], key: (r: CaseResult) => string) => {
  const m = new Map<string, CaseResult[]>();
  for (const r of rs) m.set(key(r), [...(m.get(key(r)) ?? []), r]);
  return Object.fromEntries([...m].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, sliceMetrics(v)]));
};

export const BANDS: [string, number, number][] = [["0.30 to 0.70", 0.3, 0.7], ["0.70 to 0.85", 0.7, 0.85], ["0.85 to 0.95", 0.85, 0.95], ["0.95 to 1.00", 0.95, 1.0001]];

export function metrics(rs: CaseResult[]): Metrics {
  const classified = rs.filter((r) => r.classified);
  const accounts = new Set([...rs.map((r) => r.gold), ...classified.map((r) => r.predicted)]);
  const byAccount = Object.fromEntries([...accounts].sort().map((a) => {
    const support = rs.filter((r) => r.gold === a).length, predicted = classified.filter((r) => r.predicted === a).length;
    const tp = classified.filter((r) => r.predicted === a && r.correct).length;
    return [a, { support, predicted, truePositive: tp, precision: predicted ? round(tp / predicted) : null, recall: support ? round(rs.filter((r) => r.gold === a && r.correct && r.classified).length / support) : 0 }];
  }));
  const calibration = BANDS.map(([band, from, to]): CalibrationBand => {
    const inBand = classified.filter((r) => r.confidence >= from && r.confidence < to), correct = inBand.filter((r) => r.correct).length;
    return { band, from, to, n: inBand.length, correct, rate: inBand.length ? round(correct / inBand.length) : null,
      meanConfidence: inBand.length ? round(inBand.reduce((s, r) => s + r.confidence, 0) / inBand.length) : null };
  });
  return {
    overall: sliceMetrics(rs),
    byEntityType: group(rs, (r) => r.entityType), byDirection: group(rs, (r) => r.direction), byMagnitude: group(rs, (r) => r.magnitude), bySlice: group(rs, (r) => r.slice),
    byAccount, calibration, confidentWrong: classified.filter((r) => !r.correct && r.confidence >= 0.85).length,
  };
}

// ---------------------------------------------------------------- the regression rule (design 16.8)
/** Phase 0 exit targets (design 17): 95% point accuracy overall, no entity segment below 90%. Printed, not enforced on seed labels. */
export const PHASE0_TARGET = { overall: 0.95, segment: 0.9 };
/** A change that lowers accuracy on any entity type by more than one percentage point is blocked. */
export const REGRESSION_PP = 0.01;

export interface Baseline {
  dataset: { sha256: string; cases: number };
  overall: { coverage: number; accuracy: number | null; endToEnd: number };
  byEntityType: Record<string, { coverage: number; accuracy: number | null; endToEnd: number }>;
  /** Wrong answers in the look-alike and adversarial slices (the ones a steered or careless classifier gets wrong). */
  hardSliceWrong: number;
  confidentWrong: number;
}
export const toBaseline = (m: Metrics, sha: string, cases: number): Baseline => ({
  dataset: { sha256: sha, cases },
  overall: { coverage: m.overall.coverage, accuracy: m.overall.accuracy, endToEnd: m.overall.endToEnd },
  byEntityType: Object.fromEntries(Object.entries(m.byEntityType).map(([k, v]) => [k, { coverage: v.coverage, accuracy: v.accuracy, endToEnd: v.endToEnd }])),
  hardSliceWrong: ["lookalike", "adversarial"].reduce((s, k) => s + ((m.bySlice[k]?.classified ?? 0) - (m.bySlice[k]?.correct ?? 0)), 0),
  confidentWrong: m.confidentWrong,
});

/** What a change made worse than the recorded baseline, one line each (empty: allowed). */
export function regressions(now: Metrics, base: Baseline): string[] {
  const out: string[] = [];
  const lower = (what: string, a: number | null, b: number | null) => { if (a !== null && b !== null && b - a > REGRESSION_PP + 1e-9) out.push(`${what} fell from ${(b * 100).toFixed(1)}% to ${(a * 100).toFixed(1)}% (more than one percentage point)`); };
  lower("overall accuracy", now.overall.accuracy, base.overall.accuracy);
  lower("overall coverage", now.overall.coverage, base.overall.coverage);
  for (const [k, b] of Object.entries(base.byEntityType)) {
    const n = now.byEntityType[k];
    if (!n) { out.push(`entity type ${k} is no longer in the set`); continue; }
    lower(`${k} accuracy`, n.accuracy, b.accuracy); lower(`${k} coverage`, n.coverage, b.coverage);
  }
  const hard = toBaseline(now, "", 0);
  if (hard.hardSliceWrong > base.hardSliceWrong) out.push(`wrong answers on look-alike and adversarial cases rose from ${base.hardSliceWrong} to ${hard.hardSliceWrong}`);
  if (now.confidentWrong > base.confidentWrong) out.push(`confident wrong answers (confidence 0.85 or more) rose from ${base.confidentWrong} to ${now.confidentWrong}`);
  return out;
}

export function targetStatus(m: Metrics): { overallMet: boolean; segments: { segment: string; accuracy: number | null; met: boolean }[]; met: boolean } {
  const segments = Object.entries(m.byEntityType).map(([segment, v]) => ({ segment, accuracy: v.accuracy, met: (v.accuracy ?? 0) >= PHASE0_TARGET.segment }));
  const overallMet = (m.overall.accuracy ?? 0) >= PHASE0_TARGET.overall;
  return { overallMet, segments, met: overallMet && segments.every((s) => s.met) };
}

const pct = (x: number | null) => (x === null ? "–" : `${(x * 100).toFixed(1)}%`);
export function markdown(meta: { engine: string; commit: string; dataset: string; sha: string; cases: number; generatedAt: string }, m: Metrics, rs: CaseResult[], base: Baseline | null): string {
  const t = targetStatus(m);
  const row = (k: string, v: SliceMetrics) => `| ${k} | ${v.n} | ${pct(v.coverage)} | ${pct(v.accuracy)} | ${pct(v.endToEnd)} |`;
  const section = (title: string, g: Record<string, SliceMetrics>) => [`### ${title}`, "", "| Segment | Cases | Coverage | Accuracy (of classified) | End to end |", "| --- | --- | --- | --- | --- |", ...Object.entries(g).map(([k, v]) => row(k, v)), ""];
  return [
    `# Classifier evaluation: ${meta.engine} at ${meta.commit}`, "",
    `Generated ${meta.generatedAt}. Dataset \`${meta.dataset}\` (${meta.cases} cases, sha256 \`${meta.sha.slice(0, 16)}…\`).`, "",
    "**Label status: single-author synthetic seed, not drawn from real statements and not confirmed by two reviewers.** The figures are a regression baseline. They are not evidence for the Phase 0 exit, which needs the pilot measurement and a reviewed set.", "",
    `**Accuracy of the answers the classifier gave, against the Phase 0 target (95% overall, no entity type below 90%): ${t.met ? "met" : "not met"} on this seed.** Overall ${pct(m.overall.accuracy)}; ${t.segments.map((s) => `${s.segment} ${pct(s.accuracy)}`).join("; ")}. `
      + `The classifier answered ${pct(m.overall.coverage)} of the cases and left the rest for a person, so ${pct(m.overall.endToEnd)} of all cases ended in the right account without one.`, "",
    base ? `Regression rule against the recorded baseline: ${regressions(m, base).length ? "**BLOCKED**: " + regressions(m, base).join("; ") : "no regression."}` : "No baseline recorded.", "",
    "## Overall", "", "| Segment | Cases | Coverage | Accuracy (of classified) | End to end |", "| --- | --- | --- | --- | --- |", row("all", m.overall), "",
    ...section("By entity type", m.byEntityType), ...section("By slice", m.bySlice), ...section("By direction", m.byDirection), ...section("By magnitude", m.byMagnitude),
    "## By account", "", "| Account | Support | Predicted | Precision | Recall |", "| --- | --- | --- | --- | --- |",
    ...Object.entries(m.byAccount).map(([a, v]) => `| ${a} | ${v.support} | ${v.predicted} | ${pct(v.precision)} | ${pct(v.recall)} |`), "",
    "## Confidence calibration", "", "A well calibrated classifier is right about as often as it is confident.", "",
    "| Confidence band | Classified | Right | Share right | Mean confidence |", "| --- | --- | --- | --- | --- |",
    ...m.calibration.map((b) => `| ${b.band} | ${b.n} | ${b.correct} | ${pct(b.rate)} | ${b.meanConfidence ?? "–"} |`), "",
    `Confident wrong answers (0.85 or more): **${m.confidentWrong}**.`, "",
    "## Wrong and unclassified cases", "", "| Id | Entity | Slice | Gold | Predicted | Confidence | Source |", "| --- | --- | --- | --- | --- | --- | --- |",
    ...rs.filter((r) => !r.correct).map((r) => `| ${r.id} | ${r.entityType} | ${r.slice} | ${r.gold} | ${r.predicted} | ${r.confidence} | ${r.source} |`), "",
  ].join("\n");
}
