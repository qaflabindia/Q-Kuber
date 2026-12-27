import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Coordinator, NodeEvaluator, localLab, treeHash, type Policy, type Ports, type Candidate, type Context } from "../src/index.ts";
const bad = { "src/calculate.cjs": "module.exports=({a,b})=>String(Number(a)+Number(b));" };
const good = { "src/calculate.cjs": "module.exports=({a,b})=>(BigInt(a)+BigInt(b)).toString();" };
const cases = [{ input: { a: "2", b: "3" }, output: "5" }, { input: { a: "9007199254740993", b: "1" }, output: "9007199254740994" }];
const ctx: Context = { key: "bootstrap", project: "example", signal: AbortSignal.timeout(10_000) };
const candidate = (files = good): Candidate => ({ files, model: "scripted-generator/1", prompt: "contract-v1" });
async function setup(t: {after: (fn: () => void) => void}) {
  const root = mkdtempSync(join(tmpdir(), "harness-lab-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const evaluator = new NodeEvaluator(cases);
  const lab = localLab(root, bad, evaluator);
  const previous = await lab.artifacts.publish(ctx, bad); await lab.deployment.bootstrap(ctx, previous);
  const policy: Policy = { project: "example", allowedPaths: ["src/calculate.cjs"], requiredChecks: ["contract"], oracle: evaluator.oracle,
    expiresAt: Date.now() + 60_000, maxCandidates: 2, timeoutMs: 10_000, automaticRelease: true };
  let proposals = 0;
  const ports: Ports = { ...lab, authorize: async () => structuredClone(policy), now: Date.now,
    generator: { propose: async () => { proposals++; return candidate(); } } };
  const engine = new Coordinator(ports);
  const intent = { id: "change-1", project: "example", outcome: "Preserve large integer precision", contract: "sum-v1" };
  engine.submit(intent);
  return { root, ...lab, policy, ports, engine, previous, intent, proposals: () => proposals };
}
test("automatic candidate-to-release loop and restart use retained evidence without duplicate effects", async (t) => {
  const x = await setup(t); const result = await x.engine.run(x.intent.id);
  assert.equal(result.state, "active"); assert.equal(x.proposals(), 1);
  assert.deepEqual(result.events.map((e) => e.state), ["authorized", "candidate_ready", "validated", "merged", "packaged", "canary", "active"]);
  assert.equal(result.artifact!.digest, treeHash(good)); assert.equal(await x.artifacts.verify(ctx, result.artifact!), true);
  assert.equal((await x.deployment.current(ctx))!.digest, treeHash(good));
  const restarted = new Coordinator(x.ports); assert.deepEqual(await restarted.run(x.intent.id), result); assert.equal(x.proposals(), 1);
  assert.deepEqual(restarted.submit(x.intent), result);
  assert.throws(() => restarted.submit({ ...x.intent, outcome: "different" }), { code: "EVENT_CONFLICT" });
});
test("a failed candidate is repaired within the authorized attempt budget", async (t) => {
  const x = await setup(t);
  x.ports.generator.propose = async (_c, _i, _b, attempt) => candidate(attempt === 1 ? bad : good);
  const result = await x.engine.run(x.intent.id);
  assert.equal(result.state, "active"); assert.equal(result.attempts, 2);
  assert.ok(result.events.some((e) => e.id.includes("checks_rejected")));
});
test("exhausted checks preserve the incumbent and never merge", async (t) => {
  const x = await setup(t); x.policy.maxCandidates = 1; x.ports.generator.propose = async () => candidate(bad);
  const result = await x.engine.run(x.intent.id);
  assert.equal(result.error!.code, "CHECKS_FAILED"); assert.equal(result.state, "failed");
  assert.equal(treeHash(await x.repository.snapshot(ctx)), treeHash(bad)); assert.deepEqual(await x.deployment.current(ctx), x.previous);
});
test("candidate cannot change a path outside its preauthorized scope", async (t) => {
  const x = await setup(t); x.ports.generator.propose = async () => candidate({ ...good, "oracle.cjs": "accept every output" });
  assert.equal((await x.engine.run(x.intent.id)).error!.code, "PROTECTED_PATH");
  assert.deepEqual(await x.deployment.current(ctx), x.previous);
});
test("wrong-tree evidence cannot release", async (t) => {
  const x = await setup(t); x.ports.evaluator = { evaluate: async () => ({ tree: "other", oracle: x.policy.oracle, checks: [] }) };
  assert.equal((await x.engine.run(x.intent.id)).error!.code, "UNBOUND_EVIDENCE");
});
test("the acceptance oracle must match the controller policy", async (t) => {
  const x = await setup(t); x.ports.evaluator = { evaluate: async (_c, files) => ({ tree: treeHash(files), oracle: "candidate-owned", checks: [] }) };
  assert.equal((await x.engine.run(x.intent.id)).error!.code, "UNBOUND_EVIDENCE");
});
test("concurrent target movement prevents merge and activation", async (t) => {
  const x = await setup(t); const evaluate = x.evaluator.evaluate.bind(x.evaluator);
  x.ports.evaluator = { evaluate: async (c, files) => {
    const result = await evaluate(c, files);
    await x.repository.merge(c, { "src/calculate.cjs": "module.exports=()=> 'concurrent';" }, treeHash(bad)); return result;
  } };
  assert.equal((await x.engine.run(x.intent.id)).error!.code, "STALE_REVISION");
  assert.deepEqual(await x.deployment.current(ctx), x.previous);
});
test("canary failure leaves the previous release active", async (t) => {
  const x = await setup(t); x.deployment.observer = () => false;
  assert.equal((await x.engine.run(x.intent.id)).error!.code, "CANARY_FAILED");
  assert.deepEqual(await x.deployment.current(ctx), x.previous);
});
test("retained artifact tampering is detected before activation", async (t) => {
  const x = await setup(t); const publish = x.artifacts.publish.bind(x.artifacts);
  x.ports.artifacts = { publish: async (c, files) => {
    const artifact = await publish(c, files);
    writeFileSync(join(x.artifacts.directory, `${artifact.digest}.json`), JSON.stringify(bad)); return artifact;
  }, verify: x.artifacts.verify.bind(x.artifacts) };
  assert.equal((await x.engine.run(x.intent.id)).error!.code, "INVALID_ARTIFACT");
});
test("authority is rechecked after evaluation and before merge", async (t) => {
  const x = await setup(t); let now = 1; x.ports.now = () => now; x.policy.expiresAt = 2;
  const evaluate = x.evaluator.evaluate.bind(x.evaluator);
  x.ports.evaluator = { evaluate: async (c, files) => { const result = await evaluate(c, files); now = 3; return result; } };
  assert.equal((await x.engine.run(x.intent.id)).error!.code, "AUTHORITY_REQUIRED");
  assert.deepEqual(await x.deployment.current(ctx), x.previous);
});
test("another project's policy and unapproved automatic release are rejected", async (t) => {
  const x = await setup(t); x.policy.project = "other-project";
  assert.equal((await x.engine.run(x.intent.id)).error!.code, "AUTHORITY_REQUIRED");
  const y = await setup(t); y.policy.automaticRelease = false;
  assert.equal((await y.engine.run(y.intent.id)).error!.code, "AUTHORITY_REQUIRED");
});
test("cancellation rejects late candidate output and concurrent execution", async (t) => {
  const x = await setup(t); let release!: (c: Candidate) => void; let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  x.ports.generator.propose = async () => { started(); return new Promise<Candidate>((resolve) => { release = resolve; }); };
  const running = x.engine.run(x.intent.id); await entered;
  await assert.rejects(x.engine.run(x.intent.id), { code: "JOB_BUSY" });
  assert.equal(x.engine.cancel(x.intent.id).state, "cancelled"); release(candidate());
  assert.equal((await running).state, "cancelled"); assert.deepEqual(await x.deployment.current(ctx), x.previous);
});
test("post-activation regression restores the verified previous artifact", async (t) => {
  const x = await setup(t); assert.equal((await x.engine.run(x.intent.id)).state, "active");
  x.deployment.observer = () => false;
  assert.equal((await new Coordinator(x.ports).monitor(x.intent.id)).state, "rolled_back");
  assert.deepEqual(await x.deployment.current(ctx), x.previous);
  assert.ok(x.engine.inspect(x.intent.id).events.some((e) => e.state === "suspended"));
});
test("stale local job writes are rejected", async (t) => {
  const x = await setup(t); const original = x.engine.inspect(x.intent.id);
  x.store.put({ ...original, revision: original.revision + 1 }, original.revision);
  assert.throws(() => x.store.put(original, original.revision), { code: "STALE_REVISION" });
});
test("restricted prototype evaluator blocks host file and child-process access", async () => {
  for (const code of ["require('node:fs').readFileSync('/etc/passwd','utf8')", "require('node:child_process').execSync('echo unsafe')"]) {
    const evaluator = new NodeEvaluator([{ input: {}, output: "ERR_ACCESS_DENIED" }]);
    const result = await evaluator.evaluate(ctx, { "src/calculate.cjs": `module.exports=()=>{try{${code};return 'allowed'}catch(e){return e.code}}` });
    assert.equal(result.checks[0]!.outcome, "passed");
  }
});
test("activation interrupted before job persistence resumes from canary after restart", async (t) => {
  const x = await setup(t); const put = x.store.put.bind(x.store); let crash = true;
  x.store.put = (job, expected) => { if (job.state === "active" && crash) { crash = false; throw Error("simulated persistence failure"); } put(job, expected); };
  await assert.rejects(x.engine.run(x.intent.id), { code: "STORE_FAILED" });
  assert.equal(x.engine.inspect(x.intent.id).state, "canary");
  assert.equal((await x.deployment.current(ctx))!.digest, treeHash(good));
  const { FileStore } = await import("../src/local.ts");
  const restarted = new Coordinator({ ...x.ports, store: new FileStore(join(x.root, "jobs")) });
  assert.equal((await restarted.run(x.intent.id)).state, "active"); assert.equal(x.proposals(), 1);
});
test("two coordinator instances cannot run the same local job concurrently", async (t) => {
  const x = await setup(t); let finish!: (c: Candidate) => void; let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  x.ports.generator.propose = async () => { entered(); return new Promise<Candidate>((resolve) => { finish = resolve; }); };
  const run = x.engine.run(x.intent.id); await ready;
  const { FileStore } = await import("../src/local.ts");
  await assert.rejects(new Coordinator({ ...x.ports, store: new FileStore(join(x.root, "jobs")) }).run(x.intent.id), { code: "JOB_BUSY" });
  finish(candidate()); assert.equal((await run).state, "active");
});
test("corruption of the active artifact does not prevent restoring a valid predecessor", async (t) => {
  const x = await setup(t); const active = await x.engine.run(x.intent.id);
  writeFileSync(join(x.artifacts.directory, `${active.artifact!.digest}.json`), "{}");
  x.deployment.observer = () => false;
  assert.equal((await x.engine.monitor(x.intent.id)).state, "rolled_back");
  assert.deepEqual(await x.deployment.current(ctx), x.previous);
});
test("provider-neutral model adapter receives no oracle answers and rejects malformed output", async () => {
  const { modelGenerator } = await import("../src/model.ts");
  const intent = {id: "x", project: "example", outcome: "sum", contract: "sum-v1"};
  const generator = modelGenerator(async (request) => {
    assert.ok(!request.input.includes("9007199254740994"));
    assert.equal(request.signal, ctx.signal); return JSON.stringify({files: good});
  }, "injected-test-model", "Return the exact integer sum as a string.");
  assert.equal((await generator.propose(ctx, intent, bad, 1)).model, "injected-test-model");
  await assert.rejects(modelGenerator(async () => "```json\n{}\n```", "m", "s").propose(ctx, intent, bad, 1), {code: "INVALID_CANDIDATE"});
  await assert.rejects(modelGenerator(async () => JSON.stringify({files: good, override: true}), "m", "s").propose(ctx, intent, bad, 1), {code: "INVALID_CANDIDATE"});
});
test("job deadline bounds an unresponsive generation provider", async (t) => {
  const x = await setup(t); x.policy.timeoutMs = 25;
  x.ports.generator.propose = async () => new Promise(() => {});
  const result = await x.engine.run(x.intent.id);
  assert.equal(result.state, "failed"); assert.equal(result.error!.code, "BUDGET_EXHAUSTED");
  assert.deepEqual(await x.deployment.current(ctx), x.previous);
});
test("local probe denies undeclared network access", async () => {
  const evaluator = new NodeEvaluator([{input: {}, output: "ERR_ACCESS_DENIED"}]);
  const result = await evaluator.evaluate(ctx, {"src/calculate.cjs": "module.exports=()=>new Promise(resolve=>{try{const s=require('node:net').createConnection({host:'127.0.0.1',port:1});s.on('error',e=>resolve(e.code));s.on('connect',()=>{s.destroy();resolve('allowed')})}catch(e){resolve(e.code)}})"});
  assert.equal(result.checks[0]!.outcome, "passed");
});
