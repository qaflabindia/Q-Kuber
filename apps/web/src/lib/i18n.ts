/**
 * Interface language (the UI wiki, core `ui.uiwiki`). The words for a language come from the core once, are kept in the web
 * server's memory, and reach every page through context, so choosing a language costs no translation call. English is the
 * source text: a word with no translation yet shows in English.
 */
import { getContext, setContext } from "svelte";

/** The languages the app offers, each named in its own script. Keep in step with UI_LANGUAGES in apps/core/src/ui-wiki.ts. */
export const LANGS = [
  { code: "en", name: "English" }, { code: "hi", name: "हिन्दी" }, { code: "ta", name: "தமிழ்" }, { code: "te", name: "తెలుగు" },
  { code: "kn", name: "ಕನ್ನಡ" }, { code: "ml", name: "മലയാളം" }, { code: "mr", name: "मराठी" }, { code: "bn", name: "বাংলা" }, { code: "gu", name: "ગુજરાતી" },
] as const;
export type Lang = (typeof LANGS)[number]["code"];
export const LANG_COOKIE = "kuber_lang";
export const isLang = (v: unknown): v is Lang => LANGS.some((l) => l.code === v);

/** The language of a visit: the chosen one (cookie) first, then the browser's Accept-Language, else English. Region tags are dropped. */
export function pickLang(...candidates: (string | null | undefined)[]): Lang {
  for (const c of candidates) {
    for (const part of String(c ?? "").split(",")) {
      const base = part.split(";")[0]!.trim().toLowerCase().split("-")[0]!;
      if (isLang(base)) return base;
    }
  }
  return "en";
}

/** The word in the chosen language, or the English text when it has no translation yet. */
export const translate = (words: Record<string, string>, english: string): string => words[english] || english;

// Context, not a module variable: the server renders many visitors at once, each in their own language.
const KEY = Symbol("ui-words");
export const provideWords = (get: () => Record<string, string>): void => { setContext(KEY, get); };
export const useT = (): ((english: string) => string) => {
  const get = getContext<(() => Record<string, string>) | undefined>(KEY);
  return (english) => translate(get?.() ?? {}, english);
};
