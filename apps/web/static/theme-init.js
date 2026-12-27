/* Runs synchronously in <head>, before first paint: sets data-theme on <html> so there is no flash of the wrong theme.
   Same rule as src/lib/theme.ts (key, values, resolution); tests/web-theme.test.ts keeps them in step.
   A static file, not inline, because the CSP allows scripts from our own origin only. */
(function () {
  try {
    var p = localStorage.getItem("kuber:theme");
    if (p !== "light" && p !== "dark" && p !== "system") p = "system";
    var t = p === "system" ? (window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark") : p;
    var d = document.documentElement;
    d.setAttribute("data-theme", t);
    d.setAttribute("data-theme-pref", p);
    var m = document.querySelector('meta[name="theme-color"]');
    if (m) m.setAttribute("content", t === "light" ? "#f4f2ed" : "#04060c");
  } catch (e) { /* private mode: Night, the default */ }
})();
