/** Appearance: the same three choices as qli.org.in (Match system, Day, Night), and the pre-paint script agrees with the app. */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_RESOLVED, THEME_COLOR, THEME_LABEL, THEME_ORDER, THEME_STORAGE_KEY, isThemePreference, nextPreference, resolvePreference } from "../apps/web/src/lib/theme.ts";

const WEB = join(__dirname, "..", "apps", "web");
const init = readFileSync(join(WEB, "static", "theme-init.js"), "utf8");
const css = readFileSync(join(WEB, "src", "lib", "styles", "app.css"), "utf8");

/** Run theme-init.js against a fake page, as the browser would before first paint. */
function boot(stored: string | null | "throws", prefersLight: boolean) {
  const attrs: Record<string, string> = {}; let meta = "";
  const doc = { documentElement: { setAttribute: (k: string, v: string) => { attrs[k] = v; } }, querySelector: () => ({ setAttribute: (_: string, v: string) => { meta = v; } }) };
  const win = { matchMedia: () => ({ matches: prefersLight }) };
  const storage = { getItem: (k: string) => { if (stored === "throws") throw new Error("denied"); return k === THEME_STORAGE_KEY ? stored : null; } };
  new Function("localStorage", "window", "document", init)(storage, win, doc);
  return { attrs, meta };
}

describe("choices", () => {
  it("are Match system, Day and Night, in that order, with Night the default", () => {
    expect(THEME_ORDER).toEqual(["system", "light", "dark"]);
    expect(THEME_LABEL).toEqual({ system: "Match system", light: "Day", dark: "Night" });
    expect(DEFAULT_RESOLVED).toBe("dark");
    expect(isThemePreference("light") && isThemePreference("dark") && isThemePreference("system")).toBe(true);
    for (const bad of ["auto", "", null, undefined, 1, "LIGHT"]) expect(isThemePreference(bad)).toBe(false);
  });
  it("resolve: system follows the device, an explicit choice does not", () => {
    expect(resolvePreference("system", true)).toBe("light");
    expect(resolvePreference("system", false)).toBe("dark");
    expect(resolvePreference("light", false)).toBe("light");
    expect(resolvePreference("dark", true)).toBe("dark");
  });
  it("a button cycles system → day → night → system", () => {
    expect(nextPreference("system")).toBe("light");
    expect(nextPreference("light")).toBe("dark");
    expect(nextPreference("dark")).toBe("system");
  });
});

describe("the pre-paint script agrees with the app", () => {
  it("reads the same storage key and applies the same resolution", () => {
    expect(init).toContain(JSON.stringify(THEME_STORAGE_KEY));
    for (const stored of ["system", "light", "dark", null, "junk"] as const) for (const prefersLight of [true, false]) {
      const pref = isThemePreference(stored) ? stored : "system";
      const { attrs, meta } = boot(stored, prefersLight);
      expect(attrs["data-theme"], `${stored}/${prefersLight}`).toBe(resolvePreference(pref, prefersLight));
      expect(attrs["data-theme-pref"]).toBe(pref);
      expect(meta).toBe(THEME_COLOR[resolvePreference(pref, prefersLight)]);
    }
  });
  it("storage that throws (private mode) leaves the default and no error", () => {
    expect(() => boot("throws", true)).not.toThrow();
    expect(boot("throws", true).attrs).toEqual({});     // data-theme="dark" is already on <html> in app.html
  });
  it("app.html loads it from our own origin (the CSP forbids inline scripts) and starts on Night", () => {
    const html = readFileSync(join(WEB, "src", "app.html"), "utf8");
    expect(html).toContain('src="%sveltekit.assets%/theme-init.js"');
    expect(html).toContain('data-theme="dark"');
    expect(html).toContain(`content="${THEME_COLOR.dark}"`);
    expect(html).not.toMatch(/<script>[^<]/);
  });
});

describe("the palettes are QLI's", () => {
  const block = (sel: string) => css.slice(css.indexOf(sel), css.indexOf("\n}", css.indexOf(sel)));
  it("Night: QLI canvas, surfaces, foreground, muted and amber", () => {
    const night = block(':root[data-theme="dark"]');
    for (const v of ["#04060c", "#080c16", "#0b1120", "#101829", "#f3f1ec", "#9ea6b8", "#f0a93b", "#f9d296", "color-scheme: dark"]) expect(night, v).toContain(v);
  });
  it("Day: QLI paper, surfaces, foreground, muted and darkened amber", () => {
    const day = block(':root[data-theme="light"]');
    for (const v of ["#f4f2ed", "#fbfaf7", "#ffffff", "#1a1a1f", "#5f5c56", "#9a6410", "#7d4f0a", "color-scheme: light"]) expect(day, v).toContain(v);
  });
  it("both themes define every token the other does, so no page falls back to the wrong one", () => {
    const tokens = (b: string) => new Set([...b.matchAll(/^\s*(--[\w-]+):/gm)].map((m) => m[1]));
    const night = tokens(block(':root[data-theme="dark"]')), day = tokens(block(':root[data-theme="light"]'));
    for (const t of night) expect(day.has(t), `day lacks ${t}`).toBe(true);
    for (const t of day) expect(night.has(t), `night lacks ${t}`).toBe(true);
  });
  it("no page hard-codes a colour that would ignore the theme", () => {
    const { execSync } = require("node:child_process");
    const out = execSync(`grep -rnE "#[0-9a-fA-F]{3,8}\\b|rgba?\\(" src --include=*.svelte --include=*.css --include=*.ts | grep -v "var(--" || true`, { cwd: WEB }).toString()
      .split("\n").filter(Boolean).filter((l: string) => !l.includes("styles/app.css:") && !l.includes("src/lib/theme.ts") && !l.includes("src/routes/settings/members/+page.svelte") );
    expect(out).toEqual([]);
  });
});
