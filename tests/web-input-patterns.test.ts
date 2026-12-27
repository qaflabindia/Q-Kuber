/**
 * In a Svelte attribute, `{4}` is an expression, so pattern="[A-Za-z]{4}0…" renders as "[A-Za-z]40…" and the browser
 * rejects every valid value (found 17 Nov 2026: the setup form refused any IFSC code). A pattern with a quantifier
 * must be written as an expression: pattern={"[A-Za-z]{4}0[A-Za-z0-9]{6}"}.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./helpers.ts";

function svelteFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? svelteFiles(p) : n.endsWith(".svelte") ? [p] : []; });
}

describe("web input patterns", () => {
  it("never puts a {n} quantifier inside a quoted Svelte attribute", () => {
    const bad = svelteFiles(join(ROOT, "apps", "web", "src")).flatMap((f) =>
      [...readFileSync(f, "utf8").matchAll(/pattern="[^"]*\{[0-9,]+\}[^"]*"/g)].map((m) => `${f.slice(ROOT.length + 1)}: ${m[0]}`));
    expect(bad).toEqual([]);
  });
});
