/** Local prototype adapters. No network/model vendor or application-domain dependency. */
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, rmSync, mkdtempSync, realpathSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { generateKeyPairSync, sign, verify, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { EngineError } from "./contracts.ts";
import { digest, treeHash } from "./digest.ts";
import type { Artifact, Context, Evaluation, Files, Job, Ports, Store } from "./ports.ts";
const json = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8"));
function atomic(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try { writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 }); renameSync(temp, path); }
  finally { rmSync(temp, { force: true }); }
}
// Single-host prototype: leases serialize coordinators in this process. Distributed leases are a provider responsibility.
const leases = new Set<string>();
export class FileStore implements Store {
  private root: string;
  constructor(root: string) { this.root = root; mkdirSync(root, { recursive: true }); }
  private path(id: string) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new EngineError("INVALID_INPUT");
    return join(this.root, `${id}.json`);
  }
  acquire(id: string): () => void {
    const key = realpathSync(this.root) + "/" + id; this.path(id);
    if (leases.has(key)) throw new EngineError("JOB_BUSY");
    leases.add(key); return () => { leases.delete(key); };
  }
  get(id: string): Job | undefined { const path = this.path(id); return existsSync(path) ? json<Job>(path) : undefined; }
  put(job: Job, expectedRevision: number) {
    const current = this.get(job.intent.id);
    if ((current?.revision ?? -1) !== expectedRevision) throw new EngineError("STALE_REVISION");
    atomic(this.path(job.intent.id), job);
  }
}
export class FileRepository {
  private path: string;
  constructor(root: string, baseline: Files) {
    treeHash(baseline); this.path = join(root, "repository.json");
    if (!existsSync(this.path)) atomic(this.path, baseline);
  }
  async snapshot(_c: Context): Promise<Files> { return json(this.path); }
  async merge(c: Context, files: Files, expectedTree: string) {
    const current = treeHash(await this.snapshot(c)), wanted = treeHash(files);
    if (current !== expectedTree && current !== wanted) throw new EngineError("STALE_REVISION");
    if (current !== wanted) atomic(this.path, files);
    return { tree: wanted };
  }
}
export class SignedArtifacts {
  readonly directory: string;
  private privateKey: string;
  private publicKey: string;
  constructor(root: string) {
    this.directory = join(root, "artifacts"); mkdirSync(this.directory, { recursive: true });
    const key = join(root, "signer.json");
    if (!existsSync(key)) {
      const pair = generateKeyPairSync("ed25519");
      atomic(key, { privateKey: pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString(), publicKey: pair.publicKey.export({ format: "pem", type: "spki" }).toString() });
    }
    const keys = json<{privateKey: string; publicKey: string}>(key); this.privateKey = keys.privateKey; this.publicKey = keys.publicKey;
  }
  async publish(_c: Context, files: Files): Promise<Artifact> {
    const hash = treeHash(files), path = join(this.directory, `${hash}.json`);
    if (existsSync(path) && treeHash(json(path)) !== hash) throw new EngineError("INVALID_ARTIFACT");
    if (!existsSync(path)) atomic(path, files);
    return { digest: hash, signature: sign(null, Buffer.from(hash), this.privateKey).toString("base64") };
  }
  async verify(_c: Context, artifact: Artifact): Promise<boolean> {
    try { return /^[a-f0-9]{64}$/.test(artifact.digest) && treeHash(json(join(this.directory, `${artifact.digest}.json`))) === artifact.digest && verify(null, Buffer.from(artifact.digest), this.publicKey, Buffer.from(artifact.signature, "base64")); }
    catch { return false; }
  }
  read(artifact: Artifact): Files { return json(join(this.directory, `${artifact.digest}.json`)); }
}
export class FileDeployment {
  private path: string;
  private artifacts: SignedArtifacts;
  observer: (artifact: Artifact) => boolean = () => true;
  constructor(root: string, artifacts: SignedArtifacts) { this.path = join(root, "installation.json"); this.artifacts = artifacts; }
  async bootstrap(c: Context, artifact: Artifact) {
    if (existsSync(this.path)) throw new EngineError("ALREADY_INITIALIZED");
    if (!await this.artifacts.verify(c, artifact)) throw new EngineError("INVALID_ARTIFACT");
    atomic(this.path, artifact);
  }
  async current(_c: Context): Promise<Artifact | undefined> { return existsSync(this.path) ? json(this.path) : undefined; }
  async stage(c: Context, artifact: Artifact) {
    if (!await this.artifacts.verify(c, artifact)) throw new EngineError("INVALID_ARTIFACT");
    return `staged:${artifact.digest}`;
  }
  async observe(_c: Context, artifact: Artifact) { return { passed: this.observer(artifact), receipt: `observed:${artifact.digest}` }; }
  async activate(c: Context, artifact: Artifact, expected: Artifact) {
    if (!await this.artifacts.verify(c, artifact) || !await this.artifacts.verify(c, expected)) throw new EngineError("INVALID_ARTIFACT");
    const current = await this.current(c);
    if (current?.digest !== expected.digest && current?.digest !== artifact.digest) throw new EngineError("STALE_REVISION");
    atomic(this.path, artifact); return `installed:${artifact.digest}`;
  }
  async restore(c: Context, previous: Artifact, expected: Artifact) {
    if (!await this.artifacts.verify(c, previous)) throw new EngineError("NO_PRIOR_RELEASE");
    const current = await this.current(c);
    if (current?.digest !== expected.digest && current?.digest !== previous.digest) throw new EngineError("STALE_REVISION");
    atomic(this.path, previous); return `restored:${previous.digest}`;
  }
}
export interface ProbeCase { input: unknown; output: unknown }
export class NodeEvaluator {
  readonly oracle: string;
  private cases: ProbeCase[];
  private entry: string;
  constructor(cases: ProbeCase[], entry = "src/calculate.cjs") { this.cases = structuredClone(cases); this.entry = entry; this.oracle = digest(JSON.stringify(cases)); }
  async evaluate(c: Context, files: Files): Promise<Evaluation> {
    if (Number(process.versions.node.split(".")[0]) < 25) throw new EngineError("UNSUPPORTED_PROVIDER", "local permission adapter requires Node 25; use a hardened external runner for other deployments");
    const tree = treeHash(files), workspace = realpathSync(mkdtempSync(join(tmpdir(), "harness-probe-")));
    try {
      for (const [file, content] of Object.entries(files)) { const path = join(workspace, file); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); }
      // Oracle answers remain in the parent; the candidate sees inputs only through stdin.
      const launcher = `const fs=require('node:fs');const fn=require(${JSON.stringify(join(workspace, this.entry))});const inputs=JSON.parse(fs.readFileSync(0,'utf8'));(async()=>{const results=[];for(const x of inputs)results.push(await fn(x));process.stdout.write(JSON.stringify(results));})().catch(()=>{process.exitCode=1;});`;
      const outcomes = await new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, ["--permission", `--allow-fs-read=${workspace}`, "--disable-proto=throw", "-e", launcher], {
          cwd: workspace, env: { LANG: "C", TZ: "UTC" }, stdio: ["pipe", "pipe", "pipe"], signal: c.signal, timeout: 5000, killSignal: "SIGKILL",
        });
        let output = "", bytes = 0, failed: Error | undefined;
        child.stdout.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > 256_000) { failed = new EngineError("OUTPUT_LIMIT"); child.kill("SIGKILL"); } else output += chunk.toString(); });
        child.stderr.on("data", () => {}); child.stdin.on("error", () => {});
        child.on("error", (e) => { failed = e; });
        child.on("close", (code) => code === 0 && !failed ? resolve(output) : reject(failed ?? new EngineError("PROBE_FAILED")));
        child.stdin.end(JSON.stringify(this.cases.map((x) => x.input)));
      }).catch(() => null);
      let passed = false;
      try { passed = outcomes !== null && JSON.stringify(JSON.parse(outcomes)) === JSON.stringify(this.cases.map((x) => x.output)); } catch {}
      return { tree, oracle: this.oracle, checks: [{ id: "contract", tree, outcome: passed ? "passed" : "failed" }] };
    } finally { rmSync(workspace, { recursive: true, force: true }); }
  }
}
export function localLab(root: string, baseline: Files, evaluator: Ports["evaluator"]) {
  const artifacts = new SignedArtifacts(root), deployment = new FileDeployment(root, artifacts), repository = new FileRepository(root, baseline), store = new FileStore(join(root, "jobs"));
  return { artifacts, deployment, repository, store, evaluator };
}
