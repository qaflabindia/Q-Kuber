/**
 * AGT-22 review runner (10 Dec 2026): strict patch application and the test run on a copy of the source with the
 * installed packages linked, never the source itself.
 */
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPatch } from "../services/review/patch.mjs";
import { copySource, runJob, STALE_RUNNER } from "../services/review/runner.mjs";
import { sourceFingerprint } from "../services/review/source.mjs";

const tree = (files: Record<string, string>) => {
  const d = mkdtempSync(join(tmpdir(), "patch-"));
  for (const [p, c] of Object.entries(files)) { mkdirSync(join(d, p, ".."), { recursive: true }); writeFileSync(join(d, p), c); }
  return d;
};
const read = (d: string, p: string) => readFileSync(join(d, p), "utf8");
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const MODIFY = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,3 @@
 one
-two
+TWO
 three
@@ -6,2 +6,3 @@ five
 six
 seven
+eight
`;

describe("strict patch application", () => {
  it("modifies, creates and deletes files, keeping or dropping the final newline as the diff says", () => {
    const d = tree({ "src/a.ts": "one\ntwo\nthree\nfour\nfive\nsix\nseven\n", "old.txt": "gone\n", "tail.txt": "a\nb" });
    applyPatch(d, MODIFY + `diff --git a/new/b.ts b/new/b.ts
new file mode 100644
--- /dev/null
+++ b/new/b.ts
@@ -0,0 +1,2 @@
+export const b = 1;
+// end
\\ No newline at end of file
diff --git a/old.txt b/old.txt
deleted file mode 100644
--- a/old.txt
+++ /dev/null
@@ -1 +0,0 @@
-gone
diff --git a/tail.txt b/tail.txt
--- a/tail.txt
+++ b/tail.txt
@@ -1,2 +1,2 @@
 a
-b
\\ No newline at end of file
+c
`);
    expect(read(d, "src/a.ts")).toBe("one\nTWO\nthree\nfour\nfive\nsix\nseven\neight\n");
    expect(read(d, "new/b.ts")).toBe("export const b = 1;\n// end");
    expect(existsSync(join(d, "old.txt"))).toBe(false);
    expect(read(d, "tail.txt")).toBe("a\nc\n");
  });

  it("refuses a hunk that does not match exactly, and paths outside the tree", () => {
    const d = tree({ "src/a.ts": "one\nzwei\nthree\nfour\nfive\nsix\nseven\n" });
    expect(() => applyPatch(d, MODIFY)).toThrow(/hunk 1 of src\/a.ts does not match/);
    for (const p of ["../x", ".git/config", "node_modules/zod/index.js"])
      expect(() => applyPatch(d, `diff --git a/${p} b/${p}\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1 @@\n+x\n`)).toThrow(/outside the reviewable tree/);
    expect(() => applyPatch(d, "diff --git a/x.png b/x.png\nBinary files a/x.png and b/x.png differ\n")).toThrow(/unsupported/);
    expect(() => applyPatch(d, "diff --git a/n.txt b/n.txt\n--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1 @@\n+x\n".replace(/n\.txt/g, "src/a.ts"))).toThrow(/already exists/);
  });
});

describe("review runner", () => {
  const source = () => {
    const d = tree({ "src/a.ts": "one\ntwo\nthree\nfour\nfive\nsix\nseven\n", "packages/p/index.js": "module.exports = 'workspace';\n" });
    mkdirSync(join(d, "node_modules/.pnpm/lib@1/node_modules/lib"), { recursive: true });
    writeFileSync(join(d, "node_modules/.pnpm/lib@1/node_modules/lib/index.js"), "module.exports = 'installed';\n");
    symlinkSync(".pnpm/lib@1/node_modules/lib", join(d, "node_modules/lib"));
    mkdirSync(join(d, "node_modules/@k"));
    symlinkSync("../../packages/p", join(d, "node_modules/@k/p"));
    return d;
  };

  it("links installed packages, keeps workspace packages in the copy, and never writes to the source", () => {
    const src = source(), to = join(mkdtempSync(join(tmpdir(), "copy-")), "t");
    copySource(src, to);
    expect(lstatSync(join(to, "node_modules/.pnpm")).isSymbolicLink()).toBe(true);
    expect(realpathSync(join(to, "node_modules/lib"))).toBe(realpathSync(join(src, "node_modules/.pnpm/lib@1/node_modules/lib")));
    expect(realpathSync(join(to, "node_modules/@k/p"))).toBe(realpathSync(join(to, "packages/p")));
    expect(lstatSync(join(to, "src/a.ts")).isFile()).toBe(true);
  });

  it("runs the command on the patched copy and reports its exit, and refuses a diff that does not match its digest", async () => {
    const src = source(), work = mkdtempSync(join(tmpdir(), "work-"));
    const command = "grep -q eight src/a.ts && node -e \"console.log(require('lib'), require('@k/p'))\"";
    const ok = await runJob({ id: "j1", diff: MODIFY, diffSha: sha(MODIFY), command, timeoutMs: 30000 }, { source: src, work });
    expect(ok).toMatchObject({ id: "j1", exitCode: 0, output: "installed workspace\n" });
    expect(read(src, "src/a.ts")).not.toContain("eight");
    expect(await runJob({ id: "j2", diff: MODIFY, diffSha: sha(MODIFY), command: "exit 3", timeoutMs: 30000 }, { source: src, work })).toMatchObject({ exitCode: 3 });
    expect(await runJob({ id: "j3", diff: MODIFY, diffSha: "0".repeat(64), command: "true", timeoutMs: 30000 }, { source: src, work })).toMatchObject({ exitCode: 98 });
    const slow = await runJob({ id: "j4", diff: MODIFY, diffSha: sha(MODIFY), command: "sleep 30", timeoutMs: 500 }, { source: src, work });
    expect(slow.exitCode).not.toBe(0);
    expect(slow.output).toMatch(/Stopped after/);
  });

  it("says it is out of date when core was built from other source, instead of refusing the change", async () => {
    const src = source(), work = mkdtempSync(join(tmpdir(), "work-"));
    mkdirSync(join(src, "apps/a/src"), { recursive: true });
    writeFileSync(join(src, "apps/a/src/x.ts"), "export const x = 1;\n");
    const core = sourceFingerprint(src);
    const job = { diff: MODIFY, diffSha: sha(MODIFY), command: "true", timeoutMs: 30000, source: core };
    expect(await runJob({ id: "j1", ...job }, { source: src, work })).toMatchObject({ exitCode: 0 });
    // Installed packages and build output are not source.
    mkdirSync(join(src, "apps/a/src/node_modules"), { recursive: true });
    writeFileSync(join(src, "apps/a/src/node_modules/y.js"), "1");
    expect(sourceFingerprint(src)).toBe(core);
    writeFileSync(join(src, "apps/a/src/x.ts"), "export const x = 2;\n");
    expect(await runJob({ id: "j2", ...job }, { source: src, work })).toMatchObject({ exitCode: 95, output: STALE_RUNNER });
  });
});
