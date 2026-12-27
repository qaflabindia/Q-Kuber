/** Kuber's local refactoring pilot. Activation is confined to a disposable lab. */
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { stripTypeScriptTypes, createRequire } from "node:module";
import { Coordinator, ContainerEvaluator, modelGenerator, digest, localLab, treeHash, type Context, type Policy } from "../packages/harness-engine/src/index.ts";
const root = resolve(import.meta.dirname, "..");
const profile = JSON.parse(readFileSync(join(root, "capabilities/core/classification/refactoring.json"), "utf8"));
if (profile.scope !== "disposable_local_artifact" || profile.production_activation !== false || profile.submit_source_to_provider !== false || profile.generation !== "local_structural_refactor") throw Error("unsupported release scope");
const source = readFileSync(join(root, profile.source), "utf8");
const fragment = source.slice(source.indexOf("export const CATEGORIES"), source.indexOf("export interface Classification"));
if (!fragment.includes("function categoryAccount")) throw Error("classifier extraction boundary changed");
const entry: string = profile.entry;
const rules = readFileSync(join(root, "modules/agent/src/classification-categories.json"), "utf8");
const baseline = { [entry]: stripTypeScriptTypes(fragment.replace(/^export /gm, "").replace("categoryRules", rules)) + "\nmodule.exports = ({narration,direction,chart}) => categoryAccount(narration,direction,chart);\n" };
const fixture = JSON.parse(readFileSync(join(root, profile.fixtures), "utf8")) as { cases: { input: unknown; output: unknown }[] };
// Supplement portable examples with differential regressions from the current operator.
// Expected outputs stay with the evaluator; generation and execution are entirely local.
const require = createRequire(import.meta.url);
const Module = require("node:module");
const current = new Module("baseline"); current._compile(baseline[entry] + "\nmodule.exports.categories=CATEGORIES;", "baseline.cjs");
const expectedTable = current.exports.categories.map((category: any) => ({ kind: category.kind, keywords: category.keywords,
  account: { source: category.account.source, flags: category.account.flags }, nature: category.nature, unless: category.unless ?? [] }));
const cases = [...fixture.cases];
for (const narration of ["github", "salary", "bank charges", "uber", "rent", "cpin", "cpin tds", "current account", "GITHUB123", "notion", "google-workspace", "unknown"]) {
  for (const direction of ["in", "out"]) {
    for (const nature of ["expense", "liability", "asset"]) {
      const chart = ["Software subscriptions", "Salary", "Bank charges", "Travel", "Rent", "GST output"].map((name, i) => ({ accountId: `A${i}`, name, nature }));
      const input = { narration, direction, chart };
      cases.push({ input, output: current.exports(input) });
    }
  }
}
const workspace = mkdtempSync(join(tmpdir(), "kuber-classification-refactor-"));
const worker = new ContainerEvaluator(cases, entry, "node:22-bookworm-slim");
const evaluator = { oracle: digest(JSON.stringify({ cases, expectedTable })), async evaluate(c: Context, files: Record<string, string>) {
  const result = await worker.evaluate(c, files);
  let separated = false;
  try {
    const keys = Object.keys(files).sort();
    separated = JSON.stringify(keys) === JSON.stringify([entry, profile.table].sort()) &&
      JSON.stringify(JSON.parse(files[profile.table]!)) === JSON.stringify(expectedTable) &&
      /require\(['"]\.\/categories\.json['"]\)/.test(files[entry]!);
  } catch {}
  return { ...result, oracle: evaluator.oracle, checks: [...result.checks,
    { id: "data_separation", tree: result.tree, outcome: separated ? "passed" as const : "failed" as const }] };
} };
const lab = localLab(workspace, baseline, evaluator);
const context: Context = { key: "bootstrap", project: profile.project, signal: AbortSignal.timeout(10_000) };
const initial = await worker.evaluate(context, baseline);
if (initial.checks.some(check => check.outcome !== "passed")) throw Error("current selector does not conform");
if (process.argv.includes("--check-baseline")) {
  console.log(JSON.stringify({ state: "baseline_verified", cases: cases.length, tree: initial.tree, liveModelCalls: 0 }));
  process.exit(0);
}
await lab.deployment.bootstrap(context, await lab.artifacts.publish(context, baseline));
const specification = readFileSync(join(root, profile.specification), "utf8") + "\n" + profile.instructions.join("\n");
const policy: Policy = { project: context.project, allowedPaths: [entry, profile.table], requiredChecks: ["contract", "data_separation"], oracle: evaluator.oracle,
  expiresAt: Date.now() + 180_000, maxCandidates: profile.max_candidates, timeoutMs: profile.timeout_ms, automaticRelease: true };
// Structural extraction only. No completion API or credentials enter this workflow.
const operatorStart = baseline[entry]!.indexOf("const kwPattern");
if (operatorStart < 0) throw Error("classifier operator boundary changed");
const candidate = {
  [entry]: "const CATEGORIES = require('./categories.json').map(c => ({...c, account:new RegExp(c.account.source,c.account.flags)}));\n" + baseline[entry]!.slice(operatorStart),
  [profile.table]: JSON.stringify(expectedTable, null, 2) + "\n",
};
const generator = modelGenerator(async () => JSON.stringify({ files: candidate }), "local/structural-extraction-v1", specification);
const engine = new Coordinator({ ...lab, generator, authorize: async () => policy, now: Date.now });
engine.submit({ id: profile.job, project: context.project, outcome: profile.outcome, contract: digest(specification) });
const job = await engine.run(profile.job);
const report = { ranAt: new Date().toISOString(), workspace, state: job.state, model: job.candidate?.model,
  attempts: job.attempts, caseCount: cases.length, baselineTree: treeHash(baseline), candidateTree: job.candidateTree,
  checks: job.evaluation?.checks, artifact: job.artifact, error: job.error, events: job.events,
  sourceSubmittedToProviders: false, liveModelCalls: 0,
  scope: "Isolated local artifact only; production source, Git and deployment are unchanged by this job." };
const outputIndex = process.argv.indexOf("--output");
const output = outputIndex < 0 ? join(workspace, "report.json") : resolve(process.argv[outputIndex + 1]!);
mkdirSync(dirname(output), { recursive: true }); writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify({ state: job.state, model: report.model, cases: cases.length, report: output, workspace, error: job.error }));
if (job.state !== "active") process.exitCode = 1;
