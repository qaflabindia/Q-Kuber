/**
 * A local stand-in for the coding executor's persistent workspaces, for deterministic tests and
 * journey evals. File actions run the executor's own file protocol (services/coding/workspace.mjs)
 * in a temporary directory per workspace key; Bash runs synchronously and its result is kept under an
 * operation id, as the real executor does. No network, no container, no model.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
// @ts-expect-error: plain ESM module of the coding service, without type declarations
import { fileCommand } from "../services/coding/workspace.mjs";
import type { CodingExecutor } from "../apps/core/src/capabilities/executor.ts";

export interface LocalSandbox { executor: CodingExecutor; root: string; dir(workspace: string): string; close(): void;
  /** Development-mode reasoning (the executor's assist endpoint), for evals that drive it with their own engine. */
  setAssist(fn: NonNullable<CodingExecutor["assist"]> | null): void }

export function localSandbox(): LocalSandbox {
  const root = mkdtempSync(join(tmpdir(), "kuber-sandbox-"));
  const ops = new Map<string, { workspace: string; exitCode: number; output: string }>();
  const dir = (workspace: string) => { if (!/^[a-f0-9]{64}$/.test(workspace)) throw Error("invalid_workspace"); const d = join(root, workspace); mkdirSync(join(d, ".home"), { recursive: true }); return d; };
  const env = (d: string) => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(d, ".home"), TMPDIR: join(d, ".home"), GIT_AUTHOR_NAME: "agent", GIT_AUTHOR_EMAIL: "agent@kuber.local",
    GIT_COMMITTER_NAME: "agent", GIT_COMMITTER_EMAIL: "agent@kuber.local", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
  const workspace: NonNullable<CodingExecutor["workspace"]> = async (request) => {
    const d = dir(String(request.workspace)), action = String(request.action);
    if (action === "bash") {
      const r = spawnSync("/bin/bash", ["-c", String(request.command)], { cwd: d, env: env(d), encoding: "utf8", timeout: 120000 });
      const operation = randomUUID();
      ops.set(operation, { workspace: String(request.workspace), exitCode: r.status ?? -1, output: `${r.stdout ?? ""}${r.stderr ?? ""}`.slice(0, 256000) });
      return { operation, state: "queued", exitCode: null, output: "Command queued. Use kuber_command_status with this operation id." };
    }
    if (action === "status") {
      const op = ops.get(String(request.operation));
      if (!op || op.workspace !== request.workspace) throw Error("Coding executor HTTP 404");
      return { operation: String(request.operation), state: op.exitCode === 0 ? "succeeded" : "failed", exitCode: op.exitCode, output: op.output };
    }
    const r = spawnSync("python3", ["-c", fileCommand], { cwd: d, env: env(d), input: JSON.stringify(request), encoding: "utf8" });
    return { exitCode: r.status ?? -1, output: (r.status === 0 ? r.stdout : `${r.stdout}${r.stderr}`).slice(0, 256000) };
  };
  const unsupported = async () => { throw Error("not available in the local sandbox"); };
  let assist: CodingExecutor["assist"] | null = null;
  const executor: CodingExecutor = { workspace, assist: (req, signal) => assist ? assist(req, signal) : unsupported(), health: async () => ({ status: "ok", model: "none" }), submit: unsupported, job: unsupported, retry: unsupported, artifact: unsupported, execute: unsupported };
  return { executor, root, dir, close: () => rmSync(root, { recursive: true, force: true }), setAssist: (fn) => { assist = fn; } };
}

/** Run a command in a workspace directly (test setup, not through the agent). */
export const shell = (sb: LocalSandbox, workspace: string, command: string) => execFileSync("/bin/bash", ["-c", command], { cwd: sb.dir(workspace), encoding: "utf8",
  env: { PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.org", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.org", GIT_CONFIG_GLOBAL: "/dev/null" } });
