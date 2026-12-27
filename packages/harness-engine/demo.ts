import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Coordinator, NodeEvaluator, digest, localLab, modelGenerator, treeHash, type Context, type Policy } from "./src/index.ts";
const here = dirname(fileURLToPath(import.meta.url));
const root = mkdtempSync(join(tmpdir(), "harness-engine-demo-"));
const specification = readFileSync(join(here, "examples/exact-sum/SPEC.md"), "utf8");
const fixture = JSON.parse(readFileSync(join(here, "examples/exact-sum/tests.yaml"), "utf8"));
const baseline = { "src/calculate.cjs": "module.exports=({a,b})=>String(Number(a)+Number(b));" };
const fixed = { "src/calculate.cjs": "module.exports=({a,b})=>(BigInt(a)+BigInt(b)).toString();" };
const evaluator = new NodeEvaluator(fixture.cases);
const lab = localLab(root, baseline, evaluator);
const context: Context = { key: "bootstrap", project: "exact-sum", signal: AbortSignal.timeout(10_000) };
const previous = await lab.artifacts.publish(context, baseline); await lab.deployment.bootstrap(context, previous);
const policy: Policy = { project: "exact-sum", allowedPaths: ["src/calculate.cjs"], requiredChecks: ["contract"], oracle: evaluator.oracle,
  expiresAt: Date.now() + 60_000, maxCandidates: 2, timeoutMs: 10_000, automaticRelease: true };
const observedAttempts: number[] = [];
// A deterministic completion provider keeps this demonstration repeatable and credential-free.
// Replace this injected port with an approved model transport to exercise a real LLM.
const generator = modelGenerator(async (request) => {
  const { attempt } = JSON.parse(request.input); observedAttempts.push(attempt);
  return JSON.stringify({ files: attempt === 1 ? baseline : fixed });
}, "scripted-demonstration/1", specification);
const engine = new Coordinator({ ...lab, generator, authorize: async () => policy, now: Date.now });
engine.submit({ id: "precision-repair", project: "exact-sum", outcome: "Repair exact addition for large integer strings", contract: digest(specification) });
const active = await engine.run("precision-repair");
if (active.state !== "active" || active.attempts !== 2) throw Error(`unexpected result ${JSON.stringify(active.error)}`);
const activated = await lab.deployment.current(context);
const verified = await evaluator.evaluate(context, lab.artifacts.read(activated!));
if (verified.checks[0]?.outcome !== "passed") throw Error("installed artifact failed independent examples");
lab.deployment.observer = () => false;
const restored = await engine.monitor("precision-repair");
const current = await lab.deployment.current(context);
if (restored.state !== "rolled_back" || current?.digest !== previous.digest) throw Error("rollback did not restore baseline");
const report = {
  kind: "harness-engine-prototype", ranAt: new Date().toISOString(), generator: "scripted", liveModelCalls: 0,
  project: "exact-sum", workspace: root, attempts: observedAttempts,
  assertions: { failedCandidateRejected: true, repairedCandidateActivated: true, installedExamplesPassed: true,
    activeArtifactSigned: await lab.artifacts.verify(context, active.artifact!), injectedRegressionDetected: true, previousReleaseRestored: true },
  scope: "single-coordinator local prototype; file repository and synthetic canary; Node permission worker; no production deployment",
  sourceDigests: Object.fromEntries(readdirSync(join(here, "src")).filter((p) => p.endsWith(".ts")).map((p) => [p, digest(readFileSync(join(here, "src", p), "utf8"))])),
  priorDigest: treeHash(baseline), candidateDigest: active.artifact!.digest, restoredDigest: current!.digest,
  eventHistory: restored.events, finalState: restored.state,
};
const outputIndex = process.argv.indexOf("--output");
const output = outputIndex >= 0 && process.argv[outputIndex + 1] ? resolve(process.argv[outputIndex + 1]!) : join(root, "report.json");
mkdirSync(dirname(output), { recursive: true }); writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify({ assertions: report.assertions, attempts: report.attempts, finalState: report.finalState, report: output, workspace: root }, null, 2));
