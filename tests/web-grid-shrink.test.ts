/**
 * A grid column written as plain `1fr` cannot shrink below its content, so one wide table or form pushes the whole page
 * wider than a phone or a laptop window. `minmax(0, 1fr)` can shrink. This found the Record page overflowing at 1024px
 * and the app shell overflowing on phones. Keep every one-column and equal-columns page grid in the shrinkable form.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./helpers.ts";

const SRC = join(ROOT, "apps", "web", "src");
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? files(p) : p.endsWith(".svelte") ? [p] : []; });

/** `grid-template-columns: 1fr;` and `: 1fr 1fr;` (any number of bare 1fr tracks), but not `1fr auto` or `repeat(...)`. */
const BARE = /grid-template-columns:\s*(?:1fr\s*)+[;}]/g;

describe("web layout: grid columns that must be able to shrink", () => {
  it("no page grid uses bare 1fr tracks", () => {
    const offenders: string[] = [];
    for (const f of files(SRC)) {
      const text = readFileSync(f, "utf8");
      text.split("\n").forEach((line, i) => { if (BARE.test(line)) offenders.push(`${f.slice(SRC.length + 1)}:${i + 1}  ${line.trim().slice(0, 90)}`); BARE.lastIndex = 0; });
    }
    expect(offenders, "use minmax(0, 1fr) so the column can shrink").toEqual([]);
  });

  it("the check itself recognises the bad forms and leaves the good ones", () => {
    const bad = ["grid-template-columns: 1fr;", "  .a { grid-template-columns: 1fr 1fr; }", "grid-template-columns:1fr}"];
    const good = ["grid-template-columns: minmax(0, 1fr);", "grid-template-columns: 1fr auto;", "grid-template-columns: repeat(2, 1fr);", "grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);", "grid-template-columns: 1fr 110px 110px;"];
    for (const s of bad) { expect(BARE.test(s), s).toBe(true); BARE.lastIndex = 0; }
    for (const s of good) { expect(BARE.test(s), s).toBe(false); BARE.lastIndex = 0; }
  });
});
