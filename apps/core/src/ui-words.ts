/**
 * The English words the web pages ask the UI wiki for, read from the pages' source. One list, used by
 * `scripts/ui-strings.mjs words` and by the deployment operator's language seeding (ui-seed.ts), so new words are
 * registered when a language is seeded and nobody has to load a list by hand.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export interface UiWord { en: string; context: string }

const norm = (s: string) => s.trim().replace(/\s+/g, " ");
// Words in another script (the language picker shows each language in its own script) stay as they are.
const onlyLatin = (s: string) => !/\p{L}/u.test(s.replace(/\p{Script=Latin}/gu, ""));
/** Words worth translating: letters, not a lone symbol, not a file name. */
export const worthTranslating = (s: string) =>
  onlyLatin(s) && s.length > 1 && s.length <= 500 && /\p{L}/u.test(s) && !/^[\w./:#@-]+\.(png|svg|jpg|json|css|js)$/i.test(s);

function* pages(dir: string): Generator<string> {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) { if (e !== "node_modules" && e !== ".svelte-kit") yield* pages(p); }
    else if (p.endsWith(".svelte")) yield p;
  }
}

// Menu names are data (lib/shell.ts and the layout's Help group), translated where they are shown (localiseNav), so no
// t("…") call holds them. The last few are built elsewhere: the integrity line, and the statement titles by organisation type.
const MENU_FILES = ["lib/shell.ts", "routes/+layout.svelte"];
const BUILT_ELSEWHERE = ["Ledger check unavailable", "Ledger verified", "Ledger check failed",
  "Balance sheet", "Statement of Affairs", "Profit and Loss account", "Income and Expenditure Account"];

/** One entry per distinct word, with the first page it appears on as the translator's hint. `webSrc` is apps/web/src. */
export function uiWords(webSrc: string): UiWord[] {
  const first = new Map<string, string>();
  const add = (en: string, context: string) => { if (worthTranslating(en) && !first.has(en)) first.set(en, context); };
  const literal = (quoted: string): string | null => { try { return norm(JSON.parse(quoted) as string); } catch { return null; } };
  // Every t("English") call (tx / tl where a page already had a t).
  for (const file of pages(webSrc)) {
    for (const m of readFileSync(file, "utf8").matchAll(/\b(?:t|tx|tl)\(("(?:[^"\\\n]|\\.)*")\)/g)) {
      const en = literal(m[1]!); if (en) add(en, relative(webSrc, file));
    }
  }
  for (const rel of MENU_FILES) {
    for (const m of readFileSync(join(webSrc, rel), "utf8").matchAll(/\blabel:\s*("(?:[^"\\\n]|\\.)*")/g)) {
      const en = literal(m[1]!); if (en) add(en, "menu name");
    }
  }
  for (const en of BUILT_ELSEWHERE) add(en, "menu name");
  return [...first].sort((a, b) => a[0].localeCompare(b[0])).map(([en, context]) => ({ en, context }));
}
