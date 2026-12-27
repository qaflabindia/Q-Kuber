/**
 * Tour, tip and help state. Everything here is a per-browser convenience (localStorage): which pages
 * the person has toured, whether tours start by themselves, whether screen tips show. Storage can be
 * unavailable (private windows) or throw; guidance then still works, it just is not remembered.
 */
import { STORE, tourSteps, type PageGuide, type TourStep } from "./guidance";

const read = (k: string): string | null => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* not remembered */ } };

export const guide = $state({
  /** The tour on screen, or null. */
  active: null as null | { guide: PageGuide; steps: TourStep[]; index: number },
  /** Tours start by themselves on a page's first visit. */
  auto: true,
  /** Screen tips show on hover and focus. */
  tips: true,
  /** Bumped when remembered state changes, so the help centre re-reads it. */
  version: 0,
});

/** Read the stored preferences (call once, in the browser). */
export function loadPrefs() {
  guide.auto = read(STORE.auto) !== "0";
  guide.tips = read(STORE.tips) !== "0";
}
export function setAuto(on: boolean) { guide.auto = on; write(STORE.auto, on ? "1" : "0"); }
export function setTips(on: boolean) { guide.tips = on; write(STORE.tips, on ? "1" : "0"); }

export const hasSeen = (who: string, id: string) => read(STORE.seen(who, id)) === "1";
export function markSeen(who: string, id: string) { write(STORE.seen(who, id), "1"); guide.version++; }

/** Forget every tour this person has completed, so each page's tour runs again on its next visit. */
export function resetSeen(who: string) {
  try {
    const p = STORE.prefix(who);
    for (const k of Object.keys(localStorage)) if (k.startsWith(p)) localStorage.removeItem(k);
  } catch { /* nothing to reset */ }
  guide.version++;
}

export function startTour(g: PageGuide) {
  const steps = tourSteps(g);
  if (steps.length) guide.active = { guide: g, steps, index: 0 };
}
