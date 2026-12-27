/** Resolve guidance targets (lib/guidance.ts) against the live page. Browser only. */
import type { Target } from "./guidance";

const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim().toLowerCase();

/** On screen and big enough to point at (a menu drawer that is slid away does not count). */
export function visible(el: Element): boolean {
  const r = el.getBoundingClientRect();
  if (r.width < 4 || r.height < 4) return false;
  if (r.right <= 0 || r.left >= window.innerWidth) return false;
  const s = getComputedStyle(el);
  return s.visibility !== "hidden" && s.display !== "none";
}

/** Every element a target names (a CSS selector, or a tag and text its content contains: "paired device" finds "1 paired device"). */
export function resolveAll(t: Target, root: ParentNode = document): HTMLElement[] {
  try {
    if (typeof t === "string") return [...root.querySelectorAll<HTMLElement>(t)];
    const want = norm(t.text);
    return [...root.querySelectorAll<HTMLElement>(t.tag)].filter((e) => norm(e.textContent).includes(want));
  } catch { return []; }                       // an invalid selector is no target, not an error
}

/** The first visible element of a target, or null (the step then shows as a centred card). */
export const resolveFirst = (t: Target | undefined): HTMLElement | null => (t ? resolveAll(t).find(visible) ?? null : null);
