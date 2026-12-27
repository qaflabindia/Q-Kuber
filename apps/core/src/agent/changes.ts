/**
 * FDE workbench (AGT-22): engineering changes the agent makes in an instance operator's sandbox
 * project, reviewed as a diff and released through a gate inside the task that produced them.
 *
 *   propose  The agent calls `kuber_propose_change` once its edits are done. Q-Kuber takes the
 *            project's Git diff against its last commit (a temporary index; the workspace is not
 *            touched), seals it, and starts the stated test command against exactly that tree.
 *   review   People see the diff, the files, the test run and the release gate on the task card.
 *   release  A person holding the instance operator binding releases with a fresh passkey. The gate
 *            is evaluated again at that moment, including that the workspace still has the reviewed
 *            tree. Release publishes a digest-pinned patch; Q-Kuber never applies code to itself, so
 *            the FDE applies the released patch through their own deployment pipeline.
 *
 * Gate: the tests passed on the reviewed tree; the diff is within size; it touches no governed
 * control-plane path (prompts, the tool register, policies, AGENTS.md, CI); no added line looks like a
 * credential; the task that produced it did not fail its independent check; and the person who
 * releases is not the person it was prepared for, unless they are the only instance operator.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Migration } from "@kuber/eventstore";
import { rlsForTables, IdentityError } from "@kuber/identity";
import { stepUpFresh } from "@kuber/auth";
import type { Cell } from "../cell.ts";
import { authorizeInstance } from "../capabilities/instance.ts";
import { sourceFingerprint } from "../../../../services/review/source.mjs";

export const CHANGE_MIGRATIONS: Migration[] = [{ id: "agent-changes-001", sql: `
CREATE TABLE agent.code_changes (
 tenant_id TEXT NOT NULL, change_id UUID NOT NULL, book_id TEXT NOT NULL, principal TEXT NOT NULL, task_id UUID,
 project TEXT NOT NULL, workspace TEXT NOT NULL, base_commit TEXT NOT NULL, tree TEXT NOT NULL, diff_sha TEXT NOT NULL,
 files JSONB NOT NULL, body TEXT NOT NULL, test_operation TEXT, test_state TEXT NOT NULL CHECK(test_state IN ('queued','running','succeeded','failed','unavailable')),
 test_exit INT, test_output TEXT, status TEXT NOT NULL CHECK(status IN ('proposed','released','rejected','withdrawn')),
 decided_by TEXT, decision TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), decided_at TIMESTAMPTZ,
 PRIMARY KEY(tenant_id,change_id)
);
CREATE INDEX code_changes_recent ON agent.code_changes(tenant_id,created_at DESC);
CREATE INDEX code_changes_task ON agent.code_changes(tenant_id,task_id);
` + rlsForTables("agent", ["code_changes"]) }];

export const ChangeInput = z.strictObject({
  project: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/).default("default"),
  title: z.string().trim().min(3).max(200),
  summary: z.string().trim().min(3).max(4000).describe("What changed and why, for the reviewer"),
  testCommand: z.string().trim().min(1).max(4000).describe("The command that proves the change, run against exactly the proposed tree"),
});
export type ChangeInput = z.infer<typeof ChangeInput>;

/** The governed control plane changes through the System Owner's process, never through the workbench. */
export const PROTECTED_PATHS: RegExp[] = [/^AGENTS\.md$/, /^agent\/prompts(\/|\.lock\.json$)/, /^agent\/tools\.register\.json$/, /^policies\//, /^\.github\//];
const SECRET_PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "a private key"], [/\bAKIA[0-9A-Z]{16}\b/, "an AWS access key"],
  [/\bsk-(?:ant|proj|live)-[A-Za-z0-9_-]{16,}/, "an API key"], [/\bgh[pousr]_[A-Za-z0-9]{30,}/, "a GitHub token"], [/\bxox[abpr]-[A-Za-z0-9-]{10,}/, "a Slack token"],
  [/(?:password|passwd|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*["'][^"'\s]{8,}["']/i, "a hard-coded credential"],
];
export const MAX_DIFF = 400_000, MAX_FILES = 200;
/** The source this server runs, read as it starts. */
const INSTANCE_SOURCE = sourceFingerprint(fileURLToPath(new URL("../../../../", import.meta.url)));

export interface ChangeFile { path: string; added: number; deleted: number }
export interface GateCheck { id: "tests" | "size" | "protected" | "secrets" | "check" | "reviewer"; ok: boolean; label: string; detail: string }
export interface Change {
  id: string; book: string; principal: string; taskId: string | null; project: string; baseCommit: string; tree: string; diffSha: string;
  title: string; summary: string; testCommand: string; files: ChangeFile[]; diff: string; truncated: boolean;
  test: { state: "queued" | "running" | "succeeded" | "failed" | "unavailable"; exitCode: number | null; output: string | null };
  status: "proposed" | "released" | "rejected" | "withdrawn"; decidedBy: string | null; decision: string | null; createdAt: string; decidedAt: string | null;
  gate: GateCheck[]; releasable: boolean;
}
type Row = { change_id: string; book_id: string; principal: string; task_id: string | null; project: string; workspace: string; base_commit: string; tree: string; diff_sha: string;
  files: ChangeFile[]; body: string; test_operation: string | null; test_state: Change["test"]["state"]; test_exit: number | null; test_output: string | null;
  status: Change["status"]; decided_by: string | null; decision: string | null; created_at: Date; decided_at: Date | null };
type Snapshot = { base: string; tree: string; files: ChangeFile[]; diff: string; truncated: boolean };

const conflict = (code: string, message: string, status = 409) => new IdentityError(code as never, message, status);
const ctx = (id: string, part: string) => `agent-change|${id}|${part}`;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
/** The same workspace key the sandbox tools use, so the change is read from the project the agent edited. */
export const workspaceKey = (tenant: string, book: string, principal: string, project: string) => createHash("sha256").update(JSON.stringify([tenant, book, principal, project])).digest("hex");

/** Credential-looking text on added lines (never on removed or context lines). */
export function secretsIn(diff: string): string[] {
  const found = new Set<string>();
  let file = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) { file = line.replace(/^\+\+\+ (b\/)?/, ""); continue; }
    if (!line.startsWith("+")) continue;
    for (const [re, what] of SECRET_PATTERNS) if (re.test(line)) found.add(`${what} in ${file}`);
  }
  return [...found];
}

export class Changes {
  /** The review runner's queue folder (KUBER_REVIEW_QUEUE); without one, tests run in the agent's sandbox. */
  private reviewQueue: string | null;
  private source: string;
  constructor(private cell: Cell, opts: { reviewQueue?: string | null; sourceRoot?: string } = {}) {
    this.reviewQueue = opts.reviewQueue !== undefined ? opts.reviewQueue : (process.env.KUBER_REVIEW_QUEUE || null);
    this.source = opts.sourceRoot ? sourceFingerprint(opts.sourceRoot) : INSTANCE_SOURCE;
  }

  private executor() {
    const ex = this.cell.codingExecutor;
    if (!ex?.workspace) throw conflict("sandbox_workspace_unavailable", "The sandbox workspace is not available in this instance.", 503);
    return ex as typeof ex & { workspace: NonNullable<typeof ex.workspace> };
  }

  /** The project's diff against HEAD, read with a temporary index so the agent's own index is untouched. */
  private async snapshot(workspace: string, signal?: AbortSignal): Promise<Snapshot> {
    const r = await this.executor().workspace({ workspace, action: "diff", path: "." }, signal);
    let parsed: (Snapshot & { error?: string }) | null = null;
    try { parsed = JSON.parse(r.output.trim().split("\n").at(-1) ?? ""); } catch { /* reported below */ }
    if (!parsed || parsed.error || r.exitCode !== 0) {
      const why = parsed?.error === "not_a_git_repository" ? "The project is not a Git repository. Run `git init` and commit the starting point before editing, so the change can be reviewed as a diff."
        : parsed?.error === "no_commits" ? "The project has no commit yet. Commit the starting point before editing, so the change can be reviewed as a diff."
        : `The diff could not be read: ${(parsed?.error ?? r.output).slice(0, 300)}`;
      throw conflict("change_diff_unavailable", why, 409);
    }
    return parsed;
  }

  async propose(tenant: string, book: string, principal: string, raw: unknown, taskId: string | null, signal?: AbortSignal): Promise<Change> {
    const input = ChangeInput.parse(raw);
    await authorizeInstance(this.cell, tenant, principal);
    const workspace = workspaceKey(tenant, book, principal, input.project);
    const snap = await this.snapshot(workspace, signal);
    if (!snap.files.length) throw conflict("change_empty", "There is nothing to review: the project has no changes since its last commit.", 409);
    // The test runs against exactly the proposed tree; if the workspace moved on, the run fails.
    const keys = await this.cell.store.keys(tenant), id = randomUUID(), diffSha = sha(snap.diff);
    let run: { operation?: string | null };
    if (this.reviewQueue && !snap.truncated) {
      // The review runner applies exactly the sealed diff to this instance's source and runs the test there, with the
      // installed packages and a throwaway database (the sandbox has neither).
      run = { operation: await this.enqueue(id, snap.diff, diffSha, input.testCommand) };
    } else {
      // In the sandbox: the test runs against exactly the proposed tree; if the workspace moved on, the run fails (97).
      // `git add` exits 1 when the excluded .home is also ignored, after staging everything else: that is not a failure.
      const command = `set -e\ntest "$(GIT_INDEX_FILE=".git/kuber-review-test" sh -c 'git read-tree HEAD && { git add -A -- . ":(exclude).home" >/dev/null 2>&1 || true; } && git write-tree')" = "${snap.tree}" || { echo "The workspace changed after the change was proposed." >&2; exit 97; }\n${input.testCommand}`;
      run = await this.executor().workspace({ workspace, action: "bash", path: ".", command, timeoutMs: 600000 }, signal);
    }
    const row = await this.cell.store.tenantTx(tenant, async (tx) => {
      const [open] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM agent.code_changes WHERE tenant_id=${tenant} AND principal=${principal} AND status='proposed'`;
      if (open!.n >= 50) throw conflict("change_limit", "You have 50 changes waiting for review. Release, reject or withdraw some first.", 429);
      const [r] = await tx<Row[]>`INSERT INTO agent.code_changes(tenant_id,change_id,book_id,principal,task_id,project,workspace,base_commit,tree,diff_sha,files,body,test_operation,test_state,status)
        VALUES(${tenant},${id},${book},${principal},${taskId},${input.project},${workspace},${snap.base},${snap.tree},${diffSha},${tx.json(snap.files as never)},
          ${keys.sealJson({ title: input.title, summary: input.summary, testCommand: input.testCommand, diff: snap.diff, truncated: snap.truncated }, ctx(id, "body"))},
          ${run.operation ?? null},${run.operation ? "queued" : "unavailable"},'proposed') RETURNING *`;
      await this.event(tenant, id, { changeId: id, bookId: book, status: "proposed", diffSha, tree: snap.tree, by: principal }, principal, tx);
      return r!;
    });
    return this.view(tenant, row, principal);
  }

  /** Changes this operator may see: everything in the tenant (instance operators review each other's work). */
  async list(tenant: string, principal: string, opts: { taskId?: string } = {}): Promise<Change[]> {
    await authorizeInstance(this.cell, tenant, principal);
    const rows = await this.cell.store.tenantTx(tenant, (tx) => opts.taskId
      ? tx<Row[]>`SELECT * FROM agent.code_changes WHERE tenant_id=${tenant} AND task_id=${opts.taskId} ORDER BY created_at DESC LIMIT 20`
      : tx<Row[]>`SELECT * FROM agent.code_changes WHERE tenant_id=${tenant} ORDER BY (status='proposed') DESC, created_at DESC LIMIT 50`);
    return Promise.all(rows.map((r) => this.refreshTest(tenant, r).then((x) => this.view(tenant, x, principal))));
  }

  async get(tenant: string, principal: string, id: string): Promise<Change> {
    await authorizeInstance(this.cell, tenant, principal);
    return this.view(tenant, await this.refreshTest(tenant, await this.row(tenant, id)), principal);
  }

  /** The released patch, for `git apply`. Only a released change has one. */
  async patch(tenant: string, principal: string, id: string): Promise<{ name: string; text: string; diffSha: string }> {
    await authorizeInstance(this.cell, tenant, principal);
    const r = await this.row(tenant, id);
    if (r.status !== "released") throw conflict("change_not_released", "Only a released change has a patch.", 409);
    const body = await this.body(tenant, r);
    return { name: `kuber-change-${id.slice(0, 8)}.patch`, text: body.diff, diffSha: r.diff_sha };
  }

  async decide(tenant: string, principal: string, id: string, action: "release" | "reject" | "withdraw", opts: { note?: string; diffSha?: string; stepUpAt?: number } = {}, signal?: AbortSignal): Promise<Change> {
    await authorizeInstance(this.cell, tenant, principal);
    let current = await this.refreshTest(tenant, await this.row(tenant, id));
    if (current.status !== "proposed") throw conflict("change_decided", `This change is already ${current.status}.`, 409);
    if (action === "withdraw" && current.principal !== principal) throw conflict("change_not_yours", "Only the person the change was prepared for may withdraw it.", 403);
    if (action === "release") {
      if (!stepUpFresh({ principal, su: opts.stepUpAt })) throw conflict("step_up_required", "Confirm with your passkey before releasing a change.", 403);
      if (opts.diffSha !== current.diff_sha) throw conflict("change_diff_changed", "Review the current diff before releasing.", 409);
      const view = await this.view(tenant, current, principal);
      const failing = view.gate.filter((g) => !g.ok);
      if (failing.length) throw conflict("release_gate_failed", `The release gate is not met: ${failing.map((g) => `${g.label} (${g.detail})`).join("; ")}.`, 409);
      const now = await this.snapshot(current.workspace, signal);
      if (now.tree !== current.tree) throw conflict("change_workspace_moved", "The workspace changed after this change was proposed. Ask the agent to propose it again.", 409);
    }
    const status = action === "release" ? "released" : action === "reject" ? "rejected" : "withdrawn";
    current = await this.cell.store.tenantTx(tenant, async (tx) => {
      const [u] = await tx<Row[]>`UPDATE agent.code_changes SET status=${status}, decided_by=${principal}, decision=${opts.note?.slice(0, 500) ?? null}, decided_at=now()
        WHERE tenant_id=${tenant} AND change_id=${id} AND status='proposed' RETURNING *`;
      if (!u) throw conflict("change_decided", "This change was decided by someone else just now.", 409);
      await this.event(tenant, id, { changeId: id, bookId: u.book_id, status, diffSha: u.diff_sha, tree: u.tree, by: principal }, principal, tx);
      return u;
    });
    return this.view(tenant, current, principal);
  }

  // ------------------------------------------------------------------ internals
  /** Wait (polling) until the change's test run has finished, or the time is up; returns the change as it then stands. */
  async awaitTest(tenant: string, principal: string, id: string, opts: { timeoutMs: number; signal?: AbortSignal; everyMs?: number }): Promise<Change> {
    const until = Date.now() + opts.timeoutMs;
    for (;;) {
      const c = await this.get(tenant, principal, id);
      if (!["queued", "running"].includes(c.test.state) || Date.now() >= until || opts.signal?.aborted) return c;
      await new Promise((r) => setTimeout(r, opts.everyMs ?? 5000));
    }
  }

  /** Queue a test run for the review runner; a job id is used once, so a rerun gets a new one. */
  private async enqueue(changeId: string, diff: string, diffSha: string, command: string): Promise<string> {
    const job = changeId === "" ? randomUUID() : changeId, jobs = join(this.reviewQueue!, "jobs");
    await mkdir(jobs, { recursive: true });
    await writeFile(join(jobs, `${job}.json.tmp`), JSON.stringify({ id: job, diff, diffSha, command, timeoutMs: 600000, source: this.source }), { mode: 0o640 });
    await rename(join(jobs, `${job}.json.tmp`), join(jobs, `${job}.json`));
    return `review:${job}`;
  }

  /**
   * Run a proposed change's test again in the review runner, on the same sealed diff and command: for a run the test
   * setup itself spoiled (a failed or unavailable run). Recorded as an event; the gate still needs the run to pass.
   */
  async retest(tenant: string, principal: string, id: string): Promise<Change> {
    await authorizeInstance(this.cell, tenant, principal);
    const r = await this.refreshTest(tenant, await this.row(tenant, id));
    if (r.status !== "proposed") throw conflict("change_decided", `This change is already ${r.status}.`, 409);
    if (!this.reviewQueue) throw conflict("review_runner_unavailable", "The review runner is not configured in this instance.", 503);
    if (!["failed", "unavailable"].includes(r.test_state)) throw conflict("change_test_not_failed", `The test run is ${r.test_state}; only a failed or unavailable run is run again.`, 409);
    const b = await this.body(tenant, r);
    if (b.truncated || sha(b.diff) !== r.diff_sha) throw conflict("change_diff_unavailable", "The sealed diff is incomplete; ask the agent to propose the change again.", 409);
    const operation = await this.enqueue("", b.diff, r.diff_sha, b.testCommand);
    const u = await this.cell.store.tenantTx(tenant, async (tx) => {
      const [x] = await tx<Row[]>`UPDATE agent.code_changes SET test_operation=${operation}, test_state='queued', test_exit=NULL, test_output=NULL
        WHERE tenant_id=${tenant} AND change_id=${id} AND status='proposed' AND test_state IN ('failed','unavailable') RETURNING *`;
      if (!x) throw conflict("change_decided", "This change changed just now; reload it.", 409);
      await this.event(tenant, id, { changeId: id, bookId: x.book_id, status: "proposed", retest: true, diffSha: x.diff_sha, tree: x.tree, by: principal }, principal, tx);
      return x;
    });
    return this.view(tenant, u, principal);
  }

  private async row(tenant: string, id: string): Promise<Row> {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw conflict("change_not_found", "Change not found", 404);
    const [r] = await this.cell.store.tenantTx(tenant, (tx) => tx<Row[]>`SELECT * FROM agent.code_changes WHERE tenant_id=${tenant} AND change_id=${id}`);
    if (!r) throw conflict("change_not_found", "Change not found", 404);
    return r;
  }
  private async body(tenant: string, r: Row) {
    return (await this.cell.store.keys(tenant)).openJson<{ title: string; summary: string; testCommand: string; diff: string; truncated: boolean }>(r.body, ctx(r.change_id, "body"));
  }
  private async event(tenant: string, id: string, data: Record<string, unknown>, by: string, tx: Parameters<Parameters<Cell["store"]["tenantTx"]>[1]>[0]) {
    await this.cell.store.append("agent", tenant, { streamId: `${tenant}/agent-changes/${id}`, expected: "any", events: [{ type: "AgentChangeChanged", data: data as never }] }, { principal: by }, tx);
  }

  /** Collect the test run's result once it has finished. */
  private async refreshTest(tenant: string, r: Row): Promise<Row> {
    if (!r.test_operation || !["queued", "running"].includes(r.test_state)) return r;
    let res: { exitCode: number | null; output: string; state?: string };
    if (r.test_operation.startsWith("review:")) {
      if (!this.reviewQueue) return r;
      const id = r.test_operation.slice(7);
      let done: { diffSha?: string; exitCode?: number; output?: string } | null = null;
      try { done = JSON.parse(await readFile(join(this.reviewQueue, "results", `${id}.json`), "utf8")); } catch { /* not finished */ }
      if (!done) {
        const started = await stat(join(this.reviewQueue, "running", id)).then(() => true, () => false);
        return started && r.test_state === "queued" ? { ...r, test_state: "running" } : r;
      }
      res = done.diffSha === r.diff_sha && Number.isInteger(done.exitCode) ? { exitCode: done.exitCode!, output: String(done.output ?? "") }
        : { exitCode: 98, output: "The review runner's result is not for the reviewed diff." };
    } else {
      if (!this.cell.codingExecutor?.workspace) return r;
      try { res = await this.cell.codingExecutor.workspace({ workspace: r.workspace, action: "status", path: ".", operation: r.test_operation }); } catch { return r; }
    }
    if (res.exitCode === null) return r.test_state === "running" ? r : { ...r, test_state: "running" };
    const state = res.exitCode === 0 ? "succeeded" : "failed";
    const output = (await this.cell.store.keys(tenant)).sealJson({ output: res.output.slice(-20000) }, ctx(r.change_id, "test"));
    const [u] = await this.cell.store.tenantTx(tenant, (tx) => tx<Row[]>`UPDATE agent.code_changes SET test_state=${state}, test_exit=${res.exitCode}, test_output=${output}
      WHERE tenant_id=${tenant} AND change_id=${r.change_id} AND test_state IN ('queued','running') RETURNING *`);
    return u ?? r;
  }

  private async view(tenant: string, r: Row, viewer: string): Promise<Change> {
    const body = await this.body(tenant, r);
    const output = r.test_output ? (await this.cell.store.keys(tenant)).openJson<{ output: string }>(r.test_output, ctx(r.change_id, "test")).output : null;
    const gate = await this.gate(tenant, r, body.diff, viewer);
    return { id: r.change_id, book: r.book_id, principal: r.principal, taskId: r.task_id, project: r.project, baseCommit: r.base_commit, tree: r.tree, diffSha: r.diff_sha,
      title: body.title, summary: body.summary, testCommand: body.testCommand, files: r.files, diff: body.diff, truncated: body.truncated,
      test: { state: r.test_state, exitCode: r.test_exit, output }, status: r.status, decidedBy: r.decided_by, decision: r.decision,
      createdAt: r.created_at.toISOString(), decidedAt: r.decided_at?.toISOString() ?? null, gate, releasable: r.status === "proposed" && gate.every((g) => g.ok) };
  }

  private async gate(tenant: string, r: Row, diff: string, viewer: string): Promise<GateCheck[]> {
    const protectedHits = r.files.map((f) => f.path).filter((p) => PROTECTED_PATHS.some((re) => re.test(p)));
    const secrets = secretsIn(diff);
    const size = diff.length, truncated = size >= MAX_DIFF;
    let checkVerdict: string | null = null;
    if (r.task_id) {
      const [t] = await this.cell.store.tenantTx(tenant, (tx) => tx<{ status: string; result: string | null }[]>`SELECT status, result FROM agent.orchestrator_tasks WHERE tenant_id=${tenant} AND task_id=${r.task_id}`);
      if (t?.result) try { checkVerdict = (await this.cell.store.keys(tenant)).openJson<{ check?: { verdict?: string } }>(t.result, `orchestrator|${r.task_id}|result`).check?.verdict ?? null; } catch { checkVerdict = null; }
    }
    const operators = this.cell.instanceOperators.filter((o) => o.tenant === tenant).map((o) => o.principal);
    const otherOperator = operators.some((p) => p !== r.principal);
    const testDetail = { queued: "waiting to run", running: "running", succeeded: "passed on the reviewed tree", failed: r.test_exit === 97 ? "the workspace changed after the change was proposed" : r.test_exit === 96 ? "the change does not apply to this instance's source" : r.test_exit === 95 ? "the review runner is out of date: rebuild it, then run the test again" : `failed with exit ${r.test_exit}`, unavailable: "the test could not be started" }[r.test_state];
    return [
      { id: "tests", ok: r.test_state === "succeeded", label: "Tests pass", detail: testDetail },
      { id: "size", ok: !truncated && r.files.length <= MAX_FILES, label: "Reviewable size", detail: truncated ? "the diff is too large to review in full; split the change" : `${r.files.length} file${r.files.length === 1 ? "" : "s"}, ${r.files.reduce((n, f) => n + f.added, 0)} added and ${r.files.reduce((n, f) => n + f.deleted, 0)} removed lines` },
      { id: "protected", ok: !protectedHits.length, label: "No governed paths", detail: protectedHits.length ? `${protectedHits.slice(0, 5).join(", ")} change through the System Owner's process` : "prompts, tool register, policies and CI untouched" },
      { id: "secrets", ok: !secrets.length, label: "No credentials", detail: secrets.length ? secrets.slice(0, 3).join("; ") : "no credential-like text on added lines" },
      { id: "check", ok: checkVerdict !== "fail", label: "Task check", detail: checkVerdict === "fail" ? "the task's independent check failed" : checkVerdict === "pass" ? "the task's independent check passed" : "no failed check on the task" },
      { id: "reviewer", ok: viewer !== r.principal || !otherOperator, label: "Second person", detail: viewer !== r.principal ? `released by ${viewer}, prepared for ${r.principal}` : otherOperator ? "another instance operator must release a change prepared for you" : "you are the only instance operator" },
    ];
  }
}
