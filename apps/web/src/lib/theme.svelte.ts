/** The theme in the browser: the only writer of data-theme after first paint (static/theme-init.js sets it before). */
import { DEFAULT_RESOLVED, THEME_COLOR, THEME_STORAGE_KEY, isThemePreference, resolvePreference, type ResolvedTheme, type ThemePreference } from "./theme";

export const theme = $state({ preference: "system" as ThemePreference, resolved: DEFAULT_RESOLVED as ResolvedTheme });

const prefersLight = () => matchMedia("(prefers-color-scheme: light)").matches;
function readStored(): ThemePreference {
  try { const v = localStorage.getItem(THEME_STORAGE_KEY); return isThemePreference(v) ? v : "system"; } catch { return "system"; }
}
function paint(pref: ThemePreference) {
  const r = resolvePreference(pref, prefersLight());
  theme.preference = pref; theme.resolved = r;
  const d = document.documentElement;
  d.setAttribute("data-theme", r); d.setAttribute("data-theme-pref", pref);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", THEME_COLOR[r]);
}

/** Read the stored choice and follow the operating system while it is "Match system". Returns a cleanup. */
export function initTheme(): () => void {
  paint(readStored());
  const q = matchMedia("(prefers-color-scheme: light)");
  const onChange = () => { if (readStored() === "system") paint("system"); };
  q.addEventListener("change", onChange);
  return () => q.removeEventListener("change", onChange);
}

export function chooseTheme(pref: ThemePreference) {
  paint(pref);
  try { localStorage.setItem(THEME_STORAGE_KEY, pref); } catch { /* holds for this tab only */ }
}
