/**
 * Operator tool for the UI wiki (core ui.uiwiki). It never calls a translation service: it registers English words, lists what
 * still needs translating, and stores translations that someone (or an approved translation run) produced.
 *
 *   ui-wiki-cli add <words.json>             register English words: ["Save", ...] or [{ "en": "Save", "context": "routes/stock" }, ...]
 *   ui-wiki-cli keep                         copy CSV, JSON, IFSC and other technical tokens into every language as they are
 *   ui-wiki-cli coverage                     how many words each language has, out of all words
 *   ui-wiki-cli missing <lang> [limit] [out.json]   the English words still waiting for <lang> (not the keep-as-is ones)
 *   ui-wiki-cli fill <lang> <file.json> [--overwrite]   store { "English": "translated" }; a translation in the wrong script is refused
 *   ui-wiki-cli export <lang> <out.json>     the stored words as { "English": "translated" }, for review
 *
 * Needs a database role that may write ui.uiwiki: SYSTEM_DATABASE_URL, else MIGRATION_URL (the owner), else DATABASE_URL.
 */
import { readFileSync, writeFileSync } from "node:fs";
import postgres from "postgres";
import { TRANSLATED_LANGUAGES, addWords, copyKeepAsIs, coverage, fillTranslations, missingWords, uiStrings } from "./ui-wiki.ts";

const url = process.env.SYSTEM_DATABASE_URL ?? process.env.MIGRATION_URL ?? process.env.DATABASE_URL;
const [cmd, a, b, c] = process.argv.slice(2);
const usage = () => { console.error("usage: ui-wiki-cli add <words.json> | keep | coverage | missing <lang> [limit] [out.json] | fill <lang> <file.json> [--overwrite] | export <lang> <out.json>"); process.exit(2); };
if (!cmd) usage();
if (!url) { console.error("ui-wiki-cli: set SYSTEM_DATABASE_URL, MIGRATION_URL or DATABASE_URL"); process.exit(2); }
const lang = (v: string | undefined) => {
  if (!v || !(TRANSLATED_LANGUAGES as readonly string[]).includes(v)) { console.error(`ui-wiki-cli: language must be one of ${TRANSLATED_LANGUAGES.join(", ")}`); process.exit(2); }
  return v as (typeof TRANSLATED_LANGUAGES)[number];
};
const sql = postgres(url, { max: 1, onnotice: () => undefined });
try {
  if (cmd === "add") {
    if (!a) usage();
    const raw = JSON.parse(readFileSync(a!, "utf8")) as (string | { en: string; context?: string })[];
    const words = raw.map((w) => (typeof w === "string" ? { en: w } : w)).filter((w) => w.en && w.en.length <= 500);
    console.log(`added ${await addWords(sql, words)} new of ${words.length} words`);
  } else if (cmd === "keep") {
    console.log(`copied keep-as-is words into ${await copyKeepAsIs(sql)} rows`);
  } else if (cmd === "coverage") {
    const cov = await coverage(sql);
    console.log(`words: ${cov.total}`);
    for (const l of TRANSLATED_LANGUAGES) console.log(`${l}  ${String(cov.byLanguage[l]).padStart(5)} translated, ${String(cov.total - cov.byLanguage[l]!).padStart(5)} missing`);
  } else if (cmd === "missing") {
    const words = await missingWords(sql, lang(a), Number(b) > 0 ? Number(b) : 10000);
    if (c) { writeFileSync(c, JSON.stringify(words, null, 1)); console.log(`${words.length} words -> ${c}`); } else console.log(words.join("\n"));
  } else if (cmd === "fill") {
    if (!b) usage();
    const r = await fillTranslations(sql, lang(a), JSON.parse(readFileSync(b!, "utf8")), process.argv.includes("--overwrite"));
    console.log(`stored ${r.stored}; refused ${r.refused.length} (wrong script)${r.refused.length ? ": " + r.refused.slice(0, 10).join(" | ") : ""}`);
  } else if (cmd === "export") {
    if (!b) usage();
    const words = await uiStrings(sql, lang(a) as never);
    writeFileSync(b!, JSON.stringify(words, null, 1)); console.log(`${Object.keys(words).length} words -> ${b}`);
  } else usage();
} finally { await sql.end(); }
