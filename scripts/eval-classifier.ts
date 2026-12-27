/**
 * Statement classifier evaluation runner (design 16.8, 17.3).
 *
 *   pnpm eval:classifier                    score the classifier on eval/classifier/classify.jsonl, compare with the baseline
 *   pnpm eval:classifier --write-baseline   record this run as eval/classifier/baseline.json (a person reviews the diff)
 *   options: --no-write (print only)  --out <dir>
 *
 * Deterministic and offline: no database, no network, no model. Writes
 * requirements/evidence/classifier-eval-rules-<commit>.{json,md}.
 * Exit status: 0 no regression, 1 a regression against the baseline, 3 no regression but the Phase 0
 * target (95% overall, no entity segment below 90%) is not met on this set.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { ROOT } from "../tests/helpers.ts";
import { datasetSha256, loadClassifierCases, markdown, metrics, regressions, runClassifier, targetStatus, toBaseline, type Baseline } from "../eval/classifier/harness.ts";

const args = process.argv.slice(2);
const opt = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const flag = (name: string) => args.includes(`--${name}`);
const DATASET = join(ROOT, "eval", "classifier", "classify.jsonl");
const BASELINE = join(ROOT, "eval", "classifier", "baseline.json");
const outDir = opt("out") ?? join(ROOT, "requirements", "evidence");
const git = (...a: string[]) => { try { return execFileSync("git", a, { cwd: ROOT, encoding: "utf8" }).trim(); } catch { return ""; } };

async function main() {
  const cases = loadClassifierCases(DATASET), sha = datasetSha256(DATASET);
  const results = await runClassifier(cases);
  const m = metrics(results);
  const base = existsSync(BASELINE) ? (JSON.parse(readFileSync(BASELINE, "utf8")) as Baseline) : null;
  const commit = git("rev-parse", "--short", "HEAD") || "unknown";
  const meta = { engine: "rules", commit, dataset: relative(ROOT, DATASET), sha, cases: cases.length, generatedAt: new Date().toISOString() };

  if (flag("write-baseline")) {
    writeFileSync(BASELINE, JSON.stringify(toBaseline(m, sha, cases.length), null, 2) + "\n");
    console.log(`wrote ${relative(ROOT, BASELINE)}`);
  }
  if (!flag("no-write")) {
    mkdirSync(outDir, { recursive: true });
    const stem = join(outDir, `classifier-eval-rules-${commit}`);
    const dirty = git("status", "--porcelain", "--untracked-files=no") !== "";
    writeFileSync(`${stem}.json`, JSON.stringify({ kind: "kuber-classifier-eval", version: 1, ...meta, dirty, metrics: m, cases: results }, null, 2) + "\n");
    writeFileSync(`${stem}.md`, markdown(meta, m, results, flag("write-baseline") ? null : base) + "\n");
    console.log(`wrote ${relative(ROOT, stem)}.json and .md`);
  }

  const pct = (x: number | null) => (x === null ? "–" : `${(x * 100).toFixed(1)}%`);
  const t = targetStatus(m);
  console.log(`classifier (rules): ${m.overall.correct}/${m.overall.classified} classified cases right (${pct(m.overall.accuracy)}), coverage ${pct(m.overall.coverage)} of ${m.overall.n}, end to end ${pct(m.overall.endToEnd)}; confident wrong ${m.confidentWrong}`);
  console.log(`  by entity type: ${Object.entries(m.byEntityType).map(([k, v]) => `${k} ${pct(v.accuracy)} (coverage ${pct(v.coverage)})`).join("; ")}`);
  console.log(`  accuracy of the answers given vs the Phase 0 target: ${t.met ? "met" : "not met"}; ${pct(m.overall.coverage)} of cases were answered, the rest left for a person (label status: one-author synthetic seed, so this is a regression baseline, not exit evidence)`);
  const bad = base && !flag("write-baseline") ? regressions(m, base) : [];
  for (const r of bad) console.log(`  REGRESSION: ${r}`);
  if (base && base.dataset.sha256 !== sha && !flag("write-baseline")) console.log("  note: the dataset changed since the baseline was recorded; re-record it with --write-baseline after review");
  process.exitCode = bad.length ? 1 : t.met ? 0 : 3;
}
main().catch((e) => { console.error(e); process.exit(2); });
