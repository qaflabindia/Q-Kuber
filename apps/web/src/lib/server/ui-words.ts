import { env } from "$env/dynamic/private";
import type { Lang } from "$lib/i18n";

const CORE = env.CORE_URL ?? "http://localhost:8080";
const TTL_MS = 5 * 60_000;
const cache = new Map<string, { at: number; words: Record<string, string> }>();

/**
 * The interface words for a language, as { English: translated }, from the core's UI wiki. Kept in memory for a few minutes,
 * so a page view makes no call. When the core cannot answer, the last words are served (or none, and the page shows English).
 */
export async function loadWords(lang: Lang): Promise<Record<string, string>> {
  if (lang === "en") return {};
  const hit = cache.get(lang);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.words;
  try {
    const r = await fetch(`${CORE}/ui/strings?lang=${encodeURIComponent(lang)}`, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) throw new Error(`core answered ${r.status}`);
    const words = ((await r.json()) as { words?: Record<string, string> }).words ?? {};
    cache.set(lang, { at: Date.now(), words });
    return words;
  } catch {
    return hit?.words ?? {};
  }
}
