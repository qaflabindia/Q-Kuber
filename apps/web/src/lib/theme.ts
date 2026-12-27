/**
 * How a theme is stored and resolved (plain TypeScript; tests/web-theme.test.ts). The same three
 * choices as qli.org.in: Match system, Day, Night. static/theme-init.js applies the stored choice
 * before first paint and must agree with the key, values and rule here.
 */
export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "kuber:theme";
/** Night: the default, and what renders without JavaScript. */
export const DEFAULT_RESOLVED: ResolvedTheme = "dark";
export const THEME_ORDER: ThemePreference[] = ["system", "light", "dark"];
export const THEME_LABEL: Record<ThemePreference, string> = { system: "Match system", light: "Day", dark: "Night" };
export const THEME_COLOR: Record<ResolvedTheme, string> = { dark: "#04060c", light: "#f4f2ed" };

export const isThemePreference = (v: unknown): v is ThemePreference => v === "system" || v === "light" || v === "dark";

export const resolvePreference = (p: ThemePreference, prefersLight: boolean): ResolvedTheme =>
  p === "system" ? (prefersLight ? "light" : "dark") : p;

/** The choice after this one, for a button that cycles Match system → Day → Night. */
export const nextPreference = (p: ThemePreference): ThemePreference => THEME_ORDER[(THEME_ORDER.indexOf(p) + 1) % THEME_ORDER.length]!;

/** The blog's title banner is exported as a picture for social previews, so it looks the same in either theme. */
export const BLOG_BANNER_COLOURS = { night: "#101829", washFrom: "#071227", washTo: "#182e42", rings: "rgba(240,169,59,.28)", amber: "#f0a93b", title: "#f3f1ec" } as const;
