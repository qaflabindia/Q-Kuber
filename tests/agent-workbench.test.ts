/**
 * FDE workbench (AGT-22): a code change the agent made in a sandbox project is reviewed as a diff
 * with a test run bound to the reviewed tree, and released only through the release gate by another
 * instance operator with a fresh passkey. Deterministic: a local sandbox, no model, no container.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Cell } from "@kuber/core";
import { Changes, secretsIn, workspaceKey } from "../apps/core/src/agent/changes.ts";
import { localSandbox, shell, type LocalSandbox } from "./local-sandbox.ts";
import { startCell, enrol } from "./helpers.ts";
import { drain } from "../services/review/runner.mjs";

const T = "workbench", B = "main", FDE = "system_owner:fde", PEER = "system_owner:peer", OUTSIDER = "system_owner:not-bound", CONTROLLER = "controller:asha";
let cell: Cell, stop: () => Promise<void>, sb: LocalSandbox, changes: Changes;
const ws = (project: string, who = FDE) => workspaceKey(T, B, who, project);
const repo = (project: string, files: Record<string, string>) => {
  const k = ws(project);
  shell(sb, k, "git init -q");
  for (const [p, c] of Object.entries(files)) { mkdirSync(dirname(join(sb.dir(k), p)), { recursive: true }); writeFileSync(join(sb.dir(k), p), c); }
  shell(sb, k, "git add -A && git commit -qm start");
  return k;
};
const now = () => Date.now();

beforeAll(async () => {
  sb = localSandbox();
  ({ cell, stop } = await startCell({ value: "2026-11-14" }, { codingExecutor: sb.executor, instanceClient: {} as never,
    instanceOperators: [{ tenant: T, principal: FDE }, { tenant: T, principal: PEER }] }));
  await enrol(cell, T, [FDE, PEER, OUTSIDER, CONTROLLER]);
  await cell.gl.openBook(T, B, T, "freelancer", FDE);
  changes = new Changes(cell);
});
afterAll(async () => { await stop?.(); sb?.close(); });

describe("change review and release gate (AGT-22)", () => {
  it("proposes the diff against the last commit, runs the test on that tree, and releases only through the gate", async () => {
    const k = repo("fees", { "src/fees.js": "module.exports = (x) => x * 2;\n", "test.sh": "node -e \"require('assert').equal(require('./src/fees.js')(2), 6)\"\n" });
    shell(sb, k, "printf %s 'module.exports = (x) => x * 3;\n' > src/fees.js");
    const c = await changes.propose(T, B, FDE, { project: "fees", title: "Triple the fee", summary: "Fees are three times the base now.", testCommand: "bash test.sh" }, null);
    expect(c.files).toEqual([{ path: "src/fees.js", added: 1, deleted: 1 }]);
    expect(c.diff).toMatch(/^\+module\.exports = \(x\) => x \* 3;$/m);
    expect(c.status).toBe("proposed");
    expect(shell(sb, k, "git status --porcelain")).toBe(" M src/fees.js\n");      // the agent's own index is untouched

    const seen = await changes.get(T, PEER, c.id);
    expect(seen.test).toMatchObject({ state: "succeeded", exitCode: 0 });
    expect(seen.gate.every((g) => g.ok)).toBe(true);
    expect(seen.releasable).toBe(true);

    // The person it was prepared for may not release it while another operator exists.
    const own = await changes.get(T, FDE, c.id);
    expect(own.gate.find((g) => g.id === "reviewer")).toMatchObject({ ok: false });
    await expect(changes.decide(T, FDE, c.id, "release", { diffSha: c.diffSha, stepUpAt: now() })).rejects.toThrow(/another instance operator must release/);
    // Only bound instance operators review; a controller or an unbound superuser cannot.
    await expect(changes.get(T, OUTSIDER, c.id)).rejects.toThrow(/approved instance operator/);
    await expect(changes.list(T, CONTROLLER)).rejects.toThrow();
    // Release needs a fresh passkey and the diff the reviewer saw.
    await expect(changes.decide(T, PEER, c.id, "release", { diffSha: c.diffSha })).rejects.toThrow(/passkey/);
    await expect(changes.decide(T, PEER, c.id, "release", { diffSha: "0".repeat(64), stepUpAt: now() })).rejects.toThrow(/current diff/);
    await expect(changes.patch(T, PEER, c.id)).rejects.toThrow(/Only a released change/);

    const released = await changes.decide(T, PEER, c.id, "release", { diffSha: c.diffSha, stepUpAt: now(), note: "Reviewed" });
    expect(released).toMatchObject({ status: "released", decidedBy: PEER, decision: "Reviewed" });
    const patch = await changes.patch(T, FDE, c.id);
    expect(patch.text).toBe(c.diff);
    expect(patch.name).toMatch(/^kuber-change-[0-9a-f]{8}\.patch$/);
    // The released patch applies to the starting point.
    shell(sb, k, "git stash -q");
    shell(sb, k, `cat > /tmp/kuber-${c.id}.patch <<'EOF'\n${patch.text}EOF\ngit apply /tmp/kuber-${c.id}.patch && rm /tmp/kuber-${c.id}.patch`);
    expect(shell(sb, k, "cat src/fees.js")).toBe("module.exports = (x) => x * 3;\n");
    await expect(changes.decide(T, PEER, c.id, "reject")).rejects.toThrow(/already released/);

    const events = await cell.store.readStream(T, `${T}/agent-changes/${c.id}`);
    expect(events.map((e) => [e.type, (e.data as { status: string }).status])).toEqual([["AgentChangeChanged", "proposed"], ["AgentChangeChanged", "released"]]);
  });

  it("holds a change whose tests fail, or whose workspace moved after review", async () => {
    const k = repo("broken", { "a.txt": "one\n" });
    shell(sb, k, "printf 'two\\n' > a.txt");
    const failing = await changes.propose(T, B, FDE, { project: "broken", title: "Break it", summary: "Should not ship.", testCommand: "grep -q three a.txt" }, null);
    const view = await changes.get(T, PEER, failing.id);
    expect(view.gate.find((g) => g.id === "tests")).toMatchObject({ ok: false, detail: "failed with exit 1" });
    await expect(changes.decide(T, PEER, failing.id, "release", { diffSha: failing.diffSha, stepUpAt: now() })).rejects.toThrow(/release gate is not met: Tests pass/);

    const passing = await changes.propose(T, B, FDE, { project: "broken", title: "Two", summary: "Two it is.", testCommand: "grep -q two a.txt" }, null);
    expect((await changes.get(T, PEER, passing.id)).releasable).toBe(true);
    shell(sb, k, "printf 'two\\nmore\\n' > a.txt");                       // edited after the review
    await expect(changes.decide(T, PEER, passing.id, "release", { diffSha: passing.diffSha, stepUpAt: now() })).rejects.toThrow(/workspace changed after this change was proposed/);
    await expect(changes.decide(T, PEER, passing.id, "withdraw")).rejects.toThrow(/Only the person/);
    expect((await changes.decide(T, FDE, passing.id, "withdraw")).status).toBe("withdrawn");
  });

  it("refuses governed paths and credentials, and needs a committed starting point", async () => {
    const k = repo("gov", { "agent/prompts/copilot.system.v1.md": "x\n", "src/app.ts": "export {};\n" });
    shell(sb, k, "printf 'y\\n' > agent/prompts/copilot.system.v1.md && printf %s 'const apiKey = \"abcd1234efgh5678\";\n' > src/app.ts");
    const c = await changes.propose(T, B, FDE, { project: "gov", title: "Tweak prompt", summary: "A small change.", testCommand: "true" }, null);
    const gate = (await changes.get(T, PEER, c.id)).gate;
    expect(gate.find((g) => g.id === "protected")).toMatchObject({ ok: false, detail: expect.stringContaining("agent/prompts/copilot.system.v1.md") });
    expect(gate.find((g) => g.id === "secrets")).toMatchObject({ ok: false, detail: "a hard-coded credential in src/app.ts" });
    expect(secretsIn("--- a/x\n+++ b/x\n-const password = \"oldsecret1\";\n context\n")).toEqual([]);   // removed lines are not findings

    shell(sb, ws("bare"), "printf 'x' > a.txt");
    await expect(changes.propose(T, B, FDE, { project: "bare", title: "No git", summary: "A small change.", testCommand: "true" }, null)).rejects.toThrow(/not a Git repository/);
    repo("clean", { "a.txt": "x" });
    await expect(changes.propose(T, B, FDE, { project: "clean", title: "Nothing", summary: "A small change.", testCommand: "true" }, null)).rejects.toThrow(/nothing to review/);
  });

  it("lets the only instance operator release their own change", async () => {
    const solo = new Changes(Object.assign(Object.create(Object.getPrototypeOf(cell)), cell, { instanceOperators: [{ tenant: T, principal: FDE }] }));
    const k = repo("solo", { "a.txt": "1\n" });
    shell(sb, k, "printf '2\\n' > a.txt");
    const c = await solo.propose(T, B, FDE, { project: "solo", title: "Solo", summary: "One operator.", testCommand: "grep -q 2 a.txt" }, null);
    const view = await solo.get(T, FDE, c.id);
    expect(view.gate.find((g) => g.id === "reviewer")).toMatchObject({ ok: true, detail: "you are the only instance operator" });
    expect((await solo.decide(T, FDE, c.id, "release", { diffSha: c.diffSha, stepUpAt: now() })).status).toBe("released");
  });

  // 10 Dec 2026: the seeded working copy of Q-Kuber's source ignores .home; `git add` then exits 1 although it staged the
  // change, and every proposal's test failed as "the workspace changed after the change was proposed".
  it("runs the sandbox test when the workspace ignores its .home folder", async () => {
    const k = repo("ignored-home", { ".gitignore": ".home\nnode_modules\n", "a.txt": "1\n" });
    shell(sb, k, "mkdir -p .home && printf x > .home/cache && printf '2\n' > a.txt");
    const c = await changes.propose(T, B, FDE, { project: "ignored-home", title: "Two", summary: "Two it is.", testCommand: "grep -q 2 a.txt" }, null);
    expect((await changes.get(T, PEER, c.id)).test).toMatchObject({ state: "succeeded", exitCode: 0 });
  });

  it("sends the test to the review runner, which runs it on this instance's source with the sealed diff applied", async () => {
    const queue = mkdtempSync(join(tmpdir(), "review-queue-")), work = mkdtempSync(join(tmpdir(), "review-work-"));
    const source = mkdtempSync(join(tmpdir(), "review-src-"));
    const base = { "src/fees.js": "module.exports = (x) => x * 2;\n", "test.sh": "node -e \"require('assert').equal(require('./src/fees.js')(2), 6)\"\n" };
    const k = repo("runner", base);
    for (const [p, c] of Object.entries(base)) { mkdirSync(dirname(join(source, p)), { recursive: true }); writeFileSync(join(source, p), c); }
    // The server's source is what `root` holds; the runner's is what drain is given.
    const serving = (root: string) => new Changes(cell, { reviewQueue: queue, sourceRoot: root });
    const reviewed = serving(source);
    shell(sb, k, "printf %s 'module.exports = (x) => x * 3;\n' > src/fees.js");
    const c = await reviewed.propose(T, B, FDE, { project: "runner", title: "Triple", summary: "Three times.", testCommand: "bash test.sh" }, null);
    const job = JSON.parse(readFileSync(join(queue, "jobs", `${c.id}.json`), "utf8"));
    expect(job).toMatchObject({ id: c.id, diffSha: c.diffSha, command: "bash test.sh" });
    expect((await reviewed.get(T, PEER, c.id)).test.state).toBe("queued");
    expect(await drain(queue, { source, work })).toBe(true);
    expect(existsSync(join(queue, "jobs", `${c.id}.json`))).toBe(false);
    const done = await reviewed.get(T, PEER, c.id);
    expect(done.test).toMatchObject({ state: "succeeded", exitCode: 0 });
    expect(done.gate.find((g) => g.id === "tests")).toMatchObject({ ok: true, detail: "passed on the reviewed tree" });
    expect(readFileSync(join(source, "src/fees.js"), "utf8")).toBe(base["src/fees.js"]);   // the source itself is untouched

    // A change made against another version of the source does not apply, and says so.
    const moved = mkdtempSync(join(tmpdir(), "review-src-")); cpSync(source, moved, { recursive: true });
    writeFileSync(join(moved, "src/fees.js"), "module.exports = (x) => x + x;\n");
    mkdirSync(join(moved, "services")); writeFileSync(join(moved, "services/build.js"), "1\n");
    shell(sb, k, "printf %s 'module.exports = (x) => x * 4;\n' > src/fees.js");
    const stale = await serving(moved).propose(T, B, FDE, { project: "runner", title: "Four", summary: "Four times.", testCommand: "true" }, null);
    expect(await drain(queue, { source: moved, work })).toBe(true);
    const held = await reviewed.get(T, PEER, stale.id);
    expect(held.test).toMatchObject({ state: "failed", exitCode: 96 });
    expect(held.gate.find((g) => g.id === "tests")).toMatchObject({ ok: false, detail: "the change does not apply to this instance's source" });
    // An operator runs it again once the source is right; only a failed run can be rerun, and the gate still needs a pass.
    const again = await reviewed.retest(T, PEER, stale.id);
    expect(again.test.state).toBe("queued");
    await expect(reviewed.retest(T, PEER, stale.id)).rejects.toThrow(/only a failed or unavailable run/);
    await expect(changes.retest(T, PEER, stale.id)).rejects.toThrow(/review runner is not configured/);
    expect(await drain(queue, { source, work })).toBe(true);
    expect((await reviewed.get(T, PEER, stale.id)).test).toMatchObject({ state: "succeeded", exitCode: 0 });

    // A runner left on an older build says so, not that the change does not apply.
    const behind = await serving(moved).propose(T, B, FDE, { project: "runner", title: "Behind", summary: "Older runner.", testCommand: "true" }, null);
    expect(await drain(queue, { source, work })).toBe(true);
    const told = await reviewed.get(T, PEER, behind.id);
    expect(told.test).toMatchObject({ state: "failed", exitCode: 95 });
    expect(told.gate.find((g) => g.id === "tests")).toMatchObject({ ok: false, detail: "the review runner is out of date: rebuild it, then run the test again" });

    // A result that is not for the reviewed diff does not pass the gate.
    shell(sb, k, "printf %s 'module.exports = (x) => x * 5;\n' > src/fees.js");
    const forged = await reviewed.propose(T, B, FDE, { project: "runner", title: "Five", summary: "Five times.", testCommand: "true" }, null);
    mkdirSync(join(queue, "results"), { recursive: true });
    writeFileSync(join(queue, "results", `${forged.id}.json`), JSON.stringify({ id: forged.id, diffSha: "0".repeat(64), exitCode: 0, output: "" }));
    expect((await reviewed.get(T, PEER, forged.id)).test).toMatchObject({ state: "failed", exitCode: 98 });
  });
});
