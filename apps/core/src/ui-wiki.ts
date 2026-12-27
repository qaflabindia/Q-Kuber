/**
 * The UI wiki (laksh, 12 Dec 2026): one row per interface word or phrase, one column per supported language. The
 * interface reads its words from here once per language and caches them, so choosing a language never makes a
 * translation call. English is the source text and the fallback: a word with no translation yet shows in English.
 *
 * Shared by every workspace, so there is no tenant_id and no row-level security: the table holds interface text,
 * never a person's or a workspace's data. Tenant requests may only read it (cell.ts revokes their writes); words are
 * added and translated by operators and the system role.
 *
 * The language columns match the languages the app already offers for voice. Adding a language is one more column
 * here and one more entry in UI_LANGUAGES.
 */
import type { Sql } from "postgres";
import type { Migration } from "@kuber/eventstore";

export const UI_LANGUAGES = ["en", "hi", "ta", "te", "kn", "ml", "mr", "bn", "gu"] as const;
export type UiLanguage = (typeof UI_LANGUAGES)[number];
/** The languages that have a column of their own; English is the source text. */
export const TRANSLATED_LANGUAGES = UI_LANGUAGES.filter((l): l is Exclude<UiLanguage, "en"> => l !== "en");

export const isUiLanguage = (v: unknown): v is UiLanguage => typeof v === "string" && (UI_LANGUAGES as readonly string[]).includes(v);

/** The language of a request: its cookie or Accept-Language, else English. Region tags are dropped (ta-IN is ta). */
export function pickLanguage(...candidates: (string | null | undefined)[]): UiLanguage {
  for (const c of candidates) {
    for (const part of String(c ?? "").split(",")) {
      const base = part.split(";")[0]!.trim().toLowerCase().split("-")[0]!;
      if (isUiLanguage(base)) return base;
    }
  }
  return "en";
}

const COLUMNS = TRANSLATED_LANGUAGES.map((l) => `${l} TEXT`).join(", ");

export const UIWIKI_MIGRATIONS: Migration[] = [
  {
    id: "ui-001-wiki",
    sql: `
CREATE SCHEMA IF NOT EXISTS ui;
CREATE TABLE ui.uiwiki (
  word_id    BIGSERIAL PRIMARY KEY,
  en         TEXT NOT NULL UNIQUE CHECK (length(en) BETWEEN 1 AND 500),
  context    TEXT,
  ${COLUMNS},
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE ui.uiwiki IS 'Interface words, English source in en and one translated column per language. Shared by all workspaces; no tenant data.';
`,
  },
  {
    // The first words: the brand name and tagline on the sign-in page, and the language label. Written by hand, so a
    // native speaker should review them before the wider interface is added.
    id: "ui-002-brand-words",
    sql: `
INSERT INTO ui.uiwiki (en, context, hi, ta, te, kn, ml, mr, bn, gu) VALUES
 ('Kuber', 'brand name beside the Q emblem', 'कुबेर', 'குபேர்', 'కుబేర్', 'ಕುಬೇರ', 'കുബേർ', 'कुबेर', 'কুবের', 'કુબેર'),
 ('The quantum accountant', 'brand tagline', 'क्वांटम लेखाकार', 'குவாண்டம் கணக்காளர்', 'క్వాంటం అకౌంటెంట్', 'ಕ್ವಾಂಟಮ್ ಲೆಕ್ಕಿಗ', 'ക്വാണ്ടം അക്കൗണ്ടന്റ്', 'क्वांटम लेखापाल', 'কোয়ান্টাম হিসাবরক্ষক', 'ક્વોન્ટમ હિસાબનીશ'),
 ('Language', 'label of the language picker', 'भाषा', 'மொழி', 'భాష', 'ಭಾಷೆ', 'ഭാഷ', 'भाषा', 'ভাষা', 'ભાષા')
ON CONFLICT (en) DO NOTHING;
`,
  },
];

/** Every translated word for a language as { English: translated }. English itself needs no map. */
export async function uiStrings(sql: Sql, lang: UiLanguage): Promise<Record<string, string>> {
  if (lang === "en") return {};
  const rows = await sql.unsafe<{ en: string; t: string }[]>(`SELECT en, ${lang} AS t FROM ui.uiwiki WHERE ${lang} IS NOT NULL AND ${lang} <> ''`);
  return Object.fromEntries(rows.map((r) => [r.en, r.t]));
}

/** Add English words that are not in the wiki yet; returns how many were new. */
export async function addWords(sql: Sql, words: { en: string; context?: string }[]): Promise<number> {
  let added = 0;
  for (const w of words) {
    const r = await sql`INSERT INTO ui.uiwiki (en, context) VALUES (${w.en.trim()}, ${w.context ?? null}) ON CONFLICT (en) DO NOTHING RETURNING word_id`;
    added += r.length;
  }
  return added;
}

/**
 * Technical tokens that read the same in every language: a capitals-and-digits token with a digit (80G, SHA-256), or three or four
 * capital letters (CSV, JSON, IFSC, GST). A longer capitals word such as WORKSPACE or INBOX is a label and is translated. They are copied into every language as they are, never sent for translation.
 */
export const KEEP_AS_IS = "^[A-Z0-9][A-Z0-9.+/-]*[0-9][A-Z0-9.+/-]*$|^[A-Z]{3,4}$";

/** Copy each keep-as-is word into every language column that has no value yet. Returns how many rows changed. No model is involved. */
export async function copyKeepAsIs(sql: Sql): Promise<number> {
  const set = TRANSLATED_LANGUAGES.map((l) => `${l} = COALESCE(NULLIF(${l}, ''), en)`).join(", ");
  const rows = await sql.unsafe(`UPDATE ui.uiwiki SET ${set}, updated_at = now() WHERE en ~ '${KEEP_AS_IS}' AND (${TRANSLATED_LANGUAGES.map((l) => `${l} IS NULL OR ${l} = ''`).join(" OR ")}) RETURNING word_id`);
  return rows.length;
}

/** Words with no translation in a language yet, with where they appear: the work list for a translation run. Keep-as-is words are left out. */
export async function missingWords(sql: Sql, lang: Exclude<UiLanguage, "en">, limit = 200): Promise<string[]> {
  const rows = await sql.unsafe<{ en: string }[]>(`SELECT en FROM ui.uiwiki WHERE (${lang} IS NULL OR ${lang} = '') AND en !~ '${KEEP_AS_IS}' ORDER BY word_id LIMIT ${Math.min(Math.max(limit, 1), 10000)}`);
  return rows.map((r) => r.en);
}

/** The Unicode block each language is written in. A translation with no letter in it is almost certainly the wrong language or script. */
const SCRIPTS: Record<Exclude<UiLanguage, "en">, RegExp> = {
  hi: /[\u0900-\u097F]/, mr: /[\u0900-\u097F]/, bn: /[\u0980-\u09FF]/, gu: /[\u0A80-\u0AFF]/,
  ta: /[\u0B80-\u0BFF]/, te: /[\u0C00-\u0C7F]/, kn: /[\u0C80-\u0CFF]/, ml: /[\u0D00-\u0D7F]/,
};
/** True when the text has no letters at all (digits, symbols) or has at least one letter of the language's script. */
export const inScript = (lang: Exclude<UiLanguage, "en">, text: string): boolean => !/\p{L}/u.test(text) || SCRIPTS[lang].test(text);

/**
 * Store translations ({ English: translated }) for one language. Existing translations are kept unless overwrite is set,
 * and one written in the wrong script is refused and returned, not stored (AyushPragya's seed check, which found
 * Latin-script text filed under Indian languages).
 */
export async function fillTranslations(sql: Sql, lang: Exclude<UiLanguage, "en">, words: Record<string, string>, overwrite = false): Promise<{ stored: number; refused: string[] }> {
  let stored = 0; const refused: string[] = [];
  for (const [en, t] of Object.entries(words)) {
    const text = t.trim();
    if (!text) continue;
    if (!inScript(lang, text)) { refused.push(en); continue; }
    const r = await sql.unsafe(`UPDATE ui.uiwiki SET ${lang} = $1, updated_at = now() WHERE en = $2 ${overwrite ? "" : `AND (${lang} IS NULL OR ${lang} = '')`} RETURNING word_id`, [text, en]);
    stored += r.length;
  }
  return { stored, refused };
}

/** How many words each language has a translation for, out of all words. */
export async function coverage(sql: Sql): Promise<{ total: number; byLanguage: Record<string, number> }> {
  const sel = TRANSLATED_LANGUAGES.map((l) => `count(*) FILTER (WHERE ${l} IS NOT NULL AND ${l} <> '') AS ${l}`).join(", ");
  const [row] = await sql.unsafe<Record<string, string>[]>(`SELECT count(*) AS total, ${sel} FROM ui.uiwiki`);
  return { total: Number(row!.total), byLanguage: Object.fromEntries(TRANSLATED_LANGUAGES.map((l) => [l, Number(row![l])])) };
}

/** Public, read-only: the interface words for a language. Unauthenticated on purpose (the sign-in page needs them), and safe to cache. */
export function registerUiWikiRoutes(app: { get: (path: string, handler: (req: any, reply: any) => unknown) => unknown }, sql: Sql): void {
  app.get("/ui/strings", async (req, reply) => {
    const lang = pickLanguage((req.query as { lang?: string } | undefined)?.lang);
    const words = await uiStrings(sql, lang);
    return reply.header("cache-control", "public, max-age=300").send({ lang, languages: UI_LANGUAGES, words });
  });
}
