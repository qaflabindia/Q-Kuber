/**
 * Pages show amounts and labels in the book's currency, not always the rupee.
 * The layout sets the currency (lib/currency.svelte.ts); a page that prints a rupee unit label must go through
 * forBook(), and a page must take inr()/money() from $lib/currency.svelte. Rupee-by-law pages are listed below.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { currencySymbol, inr, money } from "../apps/web/src/lib/format.ts";

const WEB = join(__dirname, "../apps/web/src");
const RUPEE_BY_LAW = ["routes/sales/", "routes/tax/", "routes/welcome/"];
const walk = (d: string): string[] => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
const pages = [...walk(join(WEB, "routes")), ...walk(join(WEB, "lib/components"))]
  .filter((p) => p.endsWith(".svelte")).map((p) => ({ rel: p.slice(WEB.length + 1), src: readFileSync(p, "utf8") }))
  .filter((p) => !RUPEE_BY_LAW.some((k) => p.rel.includes(k)));

describe("book currency", () => {
  it("names the symbol of any currency the books can use", () => {
    expect(currencySymbol("INR")).toBe("₹");
    expect(currencySymbol("USD")).toBe("$");
    expect(currencySymbol("EUR")).toBe("€");
    expect(currencySymbol("AED")).toBe("AED");
    expect(currencySymbol("XYZ")).toBe("XYZ");
  });
  it("keeps rupee amounts exactly as before and formats other currencies in thousands", () => {
    expect(inr("12345678")).toBe("₹1,23,456.78");
    expect(money("12345678", "USD")).toBe("$123,456.78");
    expect(money("-5000", "EUR")).toBe("−€50.00");
  });
  it("no page prints a rupee unit label without going through forBook()", () => {
    const bare: string[] = [];
    for (const { rel, src } of pages) {
      for (const m of src.matchAll(/\b(?:tx|t)\("((?:[^"\\]|\\.)*₹(?:[^"\\]|\\.)*)"\)/g)) {
        if (/₹\s?\d/.test(m[1]!)) continue;                       // a named amount such as ₹2,000, not a unit label
        const before = src.slice(Math.max(0, m.index! - 8), m.index!);
        if (!before.endsWith("forBook(")) bare.push(`${rel}: ${m[1]}`);
      }
    }
    expect(bare).toEqual([]);
  });
  it("no page takes inr(), money() or inrShort() from the rupee-only formatter", () => {
    const old = pages.filter((p) => /import \{[^}]*\b(inr|money|inrShort)\b[^}]*\} from "\$lib\/format"/.test(p.src)).map((p) => p.rel);
    expect(old).toEqual([]);
  });
});
