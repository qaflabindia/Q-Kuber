import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { digest, treeHash } from "./digest.ts";
import type { Context, Files, Evaluation } from "./ports.ts";

/** Disposable Linux worker: no network, host credentials, writable source or Docker socket. */
export class ContainerEvaluator {
  oracle: string;
  constructor(privateCases: { input: unknown; output: unknown }[], entry: string, image: string) {
    this.cases = structuredClone(privateCases); this.entry = entry; this.image = image;
    this.oracle = digest(JSON.stringify(this.cases));
  }
  private cases: { input: unknown; output: unknown }[];
  private entry: string;
  private image: string;
  async evaluate(c: Context, files: Files): Promise<Evaluation> {
    const tree = treeHash(files);
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), "harness-container-")));
    const name = `harness-${digest(workspace).slice(0, 20)}`;
    try {
      for (const [path, content] of Object.entries(files)) {
        const target = join(workspace, path); mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, content, { mode: 0o644 });
      }
      // mkdtemp is private by default; the unprivileged container user needs directory traversal.
      const { chmodSync } = await import("node:fs"); chmodSync(workspace, 0o755);
      const launcher = `const fs=require('node:fs');const f=require(${JSON.stringify(`/workspace/${this.entry}`)});(async()=>{const out=[];for(const x of JSON.parse(fs.readFileSync(0,'utf8')))out.push(await f(x));process.stdout.write(JSON.stringify(out));})().catch(()=>process.exit(1));`;
      const args = ["run", "--rm", "--name", name, "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
        "--pids-limit=32", "--memory=128m", "--cpus=1", "--user=65534:65534", "--mount", `type=bind,src=${workspace},dst=/workspace,readonly`,
        "--workdir=/workspace", "--entrypoint=node", "-i", this.image, "--disable-proto=throw", "-e", launcher];
      const result = await new Promise<string | null>((resolve) => {
        const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"], signal: c.signal, timeout: 15_000, killSignal: "SIGKILL" });
        let output = "", size = 0, failed = false;
        child.stdout.on("data", (chunk: Buffer) => { size += chunk.length; if (size > 256_000) { failed = true; child.kill("SIGKILL"); } else output += chunk; });
        child.stderr.on("data", () => {}); child.stdin.on("error", () => {});
        child.on("error", () => { failed = true; }); child.on("close", code => resolve(!failed && code === 0 ? output : null));
        child.stdin.end(JSON.stringify(this.cases.map(x => x.input)));
      });
      let passed = false;
      try { passed = result !== null && JSON.stringify(JSON.parse(result)) === JSON.stringify(this.cases.map(x => x.output)); } catch {}
      return { tree, oracle: this.oracle, checks: [{ id: "contract", tree, outcome: passed ? "passed" : "failed" }] };
    } finally {
      // Killing the client does not necessarily stop its container; remove the named worker explicitly.
      await new Promise<void>(resolve => { const cleanup = spawn("docker", ["rm", "-f", name], { stdio: "ignore", timeout: 5000 }); cleanup.on("error", () => resolve()); cleanup.on("close", () => resolve()); });
      rmSync(workspace, { recursive: true, force: true });
    }
  }
}
