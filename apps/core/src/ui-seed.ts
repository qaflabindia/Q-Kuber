/**
 * Seeding a language of the UI wiki on demand, by the deployment's operator (as AyushPragya's admin page does):
 * register any words the pages have gained, translate the ones a language is missing, and store them batch by batch.
 *
 * The wiki is shared by every workspace, so only the person who runs the deployment may seed it: a bound instance
 * operator (System Owner) or platform operator. The model is Sarvam, on the SARVAM_API_KEY stored in the operator's
 * own workspace (or the deployment's). Only interface text is sent: never a workspace's data.
 *
 * Checks before a word is stored: the right script, no English left, numbers and symbols kept, typed values (emails,
 * codes, identifiers) unchanged. With `check` (the default) a second model pass translates each result back without
 * seeing the source and compares the meaning; what fails stays in English. One run at a time, in this process: a
 * restart ends it, and starting it again continues, because only missing words are translated.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Sql } from "postgres";
import { IdentityError } from "@kuber/identity";
import type { Cell } from "./cell.ts";
import { TRANSLATED_LANGUAGES, addWords, copyKeepAsIs, coverage, fillTranslations, inScript, missingWords, type UiLanguage } from "./ui-wiki.ts";
import { uiWords } from "./ui-words.ts";

type Lang = Exclude<UiLanguage, "en">;
const NAMES: Record<Lang, string> = { hi: "Hindi", ta: "Tamil", te: "Telugu", kn: "Kannada", ml: "Malayalam", mr: "Marathi", bn: "Bengali", gu: "Gujarati" };
/** Rough model tokens per word, from the Tamil run of 13 December 2026: with the meaning check, and without. */
export const TOKENS_PER_WORD = { checked: 1500, unchecked: 500 };

/** One model request: a system prompt and a JSON list of items; the reply text and the tokens it cost. */
export type Chat = (system: string, items: unknown[], signal: AbortSignal) => Promise<{ text: string; tokens: number }>;
/** The provider refused the key or the account: stop the run rather than fail every batch the same way. */
export class ProviderRefused extends Error {}

export function sarvamChat(key: string, fetchImpl: typeof fetch = fetch, waitsMs = [5_000, 15_000, 45_000, 90_000, 180_000]): Chat {
  return async (system, items, signal) => {
    const body = JSON.stringify({ model: "sarvam-105b", temperature: 0, max_tokens: 16384, reasoning_effort: "low", messages: [
      { role: "system", content: `${system}\nReturn ONLY a JSON object that maps each item "id" (as a string) to your answer for it. No commentary.` },
      { role: "user", content: JSON.stringify(items) }] });
    for (let attempt = 0; ; attempt++) {
      let status = 0;
      try {
        const r = await fetchImpl("https://api.sarvam.ai/v1/chat/completions", { method: "POST", body,
          headers: { "content-type": "application/json", authorization: `Bearer ${key}`, "api-subscription-key": key },
          signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]) });
        status = r.status;
        if (r.ok) {
          const j = await r.json() as { choices: { message: { content: string | null } }[]; usage?: { total_tokens?: number } };
          return { text: j.choices[0]?.message.content ?? "", tokens: j.usage?.total_tokens ?? 0 };
        }
      } catch (e) {
        if (signal.aborted) throw e;
      }
      const retryable = status === 0 || [408, 429, 500, 502, 503, 504].includes(status);
      if (!retryable || attempt >= waitsMs.length) {
        // The reply body is not repeated: it can echo the request, key header included.
        if ([401, 402, 403, 429].includes(status)) throw new ProviderRefused(`Sarvam refused the request (HTTP ${status}). Check the Sarvam key and its credit.`);
        throw new Error(status ? `Sarvam answered HTTP ${status}` : "Sarvam could not be reached");
      }
      await new Promise((done) => setTimeout(done, waitsMs[attempt]));
    }
  };
}

const ALLOWED = /Q-Kuber|Kuber|GSTR-2B|GSTIN|GST|CGST|SGST|IGST|TDS|TCS|PAN|TAN|IFSC|UPI|CSV|JSON|PDF|XML|SHA-256|INR|USD|MSME|FIFO|GRNI|CWIP|FCRA|IFRS|ISIN|IRN|SMS|Zoho Books|Zoho|Tally|QuickBooks|API|URL|ID/g;
// Values a person types or a machine reads: translating them breaks them.
const LITERAL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+|https?:\/\/\S+|\b[\w-]+\.(?:com|in|org|net|io|md|csv|json|pdf|xml|env|yml)\b|\b[A-Za-z0-9]*[A-Z]{2,}[A-Za-z]*[-/_]?\d[\w/-]*|\b[a-z]+_[a-z_]+\b|\b[a-z]+:[a-z][\w.-]*/g;

/** Checks that need no model: what is wrong with this translation, or null. */
export function problemWith(lang: Lang, en: string, t: unknown): string | null {
  if (typeof t !== "string" || !t.trim()) return "no translation";
  if (!inScript(lang, t)) return `not in ${NAMES[lang]} script`;
  if (/[A-Za-z]{3,}/.test(t.replace(ALLOWED, ""))) return "English left in";
  const lost = (en.match(/\d+|₹|→|←|%|\{[^}]*\}/g) ?? []).filter((x) => !t.includes(x));
  if (lost.length) return `lost ${lost.join(" ")}`;
  if (/^[a-z0-9]+(?:[-_.:][a-z0-9]+)+$/.test(en) && en !== t) return "a typed value was changed";
  const changed = (en.match(LITERAL) ?? []).filter((x) => !t.includes(x.replace(/\.+$/, "")));
  return changed.length ? `a typed value was changed: ${changed.join(" ")}` : null;
}

const where = (context: string) =>
  context.replace(/^routes\/|\/?\+page\.svelte$|\/?\+layout\.svelte$|^lib\/components\/|\.svelte$/g, "").replace(/^\/+|\/+$/g, "").replaceAll("/", " > ") || "home";

const translatePrompt = (lang: Lang, glossary: Record<string, string>) =>
  `You translate the interface of Kuber, an accounting application for Indian companies (ledgers, vouchers, GST, TDS, audit), into ${NAMES[lang]}. Users are accountants.
Rules:
1. Translate the WHOLE meaning. Never drop or add a word that changes the meaning (require, must, only, not, at least, all). Do not shorten.
2. Use ordinary ${NAMES[lang]} accounting vocabulary. If the everyday term is an English loanword written in ${NAMES[lang]} script (as Indian accountants do), write it in ${NAMES[lang]} script. Do not leave English words in Latin script, except statutory codes, file formats and names of products and companies (Kuber, Q-Kuber, GST, TDS, PAN, IFSC, UPI, CSV, JSON, SHA-256, INR).
3. Register: buttons and commands use the short imperative form used in that language's mainstream software; field labels, headings and column titles are noun phrases; messages and help text are complete, polite, formal sentences. Use the same word for the same concept every time.
4. Keep numbers, currency symbols, arrows and punctuation as in the source.
5. Fixed vocabulary, always use exactly this: ${JSON.stringify(glossary)}
6. Each item has a "where" (the page it appears on) so you can pick the right sense of short words.`;
const backPrompt = (lang: Lang) =>
  `Translate each ${NAMES[lang]} user-interface string of an accounting application into plain English, as literally as you can. You are not told the original; do not guess a nicer wording.`;
const judgePrompt = `You check translations of an accounting application's interface. For each item compare "en" (the original) with "back" (a literal back-translation of the translation). Answer "ok" if the meaning is the same, including its force (require / must / only / not) and its sense (a passkey is not a password; a window is an application window). Otherwise answer "problem: " plus the difference in a few words. Small wording differences are fine.`;

/** The model's JSON object, keyed by item id. A reply that cannot be read halves the batch; a single unreadable item is left out. */
async function ask(chat: Chat, system: string, items: { id: string }[], signal: AbortSignal, spent: (n: number) => void): Promise<Record<string, unknown>> {
  if (!items.length) return {};
  for (let attempt = 0; attempt < (items.length === 1 ? 2 : 1); attempt++) {
    signal.throwIfAborted();
    const { text, tokens } = await chat(system, items, signal);
    spent(tokens);
    const json = text.replace(/<think>[\s\S]*?<\/think>/g, "").match(/\{[\s\S]*\}/)?.[0];
    try { if (json) return JSON.parse(json) as Record<string, unknown>; } catch { /* read again, or halve */ }
  }
  if (items.length === 1) return {};
  const mid = items.length >> 1;
  return { ...await ask(chat, system, items.slice(0, mid), signal, spent), ...await ask(chat, system, items.slice(mid), signal, spent) };
}

/** Translate one batch: what may be stored, and how many words were held back. */
export async function translateBatch(chat: Chat, lang: Lang, words: { en: string; context: string }[], glossary: Record<string, string>,
  check: boolean, signal: AbortSignal, spent: (n: number) => void): Promise<{ store: Record<string, string>; held: number }> {
  const items = words.map((w, i) => ({ id: String(i + 1), en: w.en, where: where(w.context) }));
  const first = await ask(chat, translatePrompt(lang, glossary), items, signal, spent);
  const passed = items.filter((i) => !problemWith(lang, i.en, first[i.id]));
  let verdict: Record<string, unknown> = {};
  if (check && passed.length) {
    const back = await ask(chat, backPrompt(lang), passed.map((i) => ({ id: i.id, text: first[i.id] as string })), signal, spent);
    verdict = await ask(chat, judgePrompt, passed.map((i) => ({ id: i.id, en: i.en, where: i.where, back: String(back[i.id] ?? "") })), signal, spent);
  }
  const good = passed.filter((i) => !check || String(verdict[i.id] ?? "").trim().toLowerCase().startsWith("ok"));
  return { store: Object.fromEntries(good.map((i) => [i.en, (first[i.id] as string).trim()])), held: items.length - good.length };
}

export function batches<T extends { en: string }>(words: T[], maxItems = 25, maxChars = 2200): T[][] {
  const out: T[][] = []; let cur: T[] = [], size = 0;
  for (const w of words) {
    if (cur.length && (cur.length === maxItems || size + w.en.length > maxChars)) { out.push(cur); cur = []; size = 0; }
    cur.push(w); size += w.en.length;
  }
  if (cur.length) out.push(cur);
  return out;
}

const REPO = resolve(import.meta.dirname, "../../..");
const WEB_SRC = resolve(REPO, "apps/web/src");

/** Register words the pages have gained since the last time, and copy the keep-as-is tokens. Returns how many were new. */
export async function registerWords(sql: Sql, webSrc = WEB_SRC): Promise<number> {
  if (!existsSync(webSrc)) return 0;
  const known = new Set((await sql<{ en: string }[]>`SELECT en FROM ui.uiwiki`).map((r) => r.en));
  const added = await addWords(sql, uiWords(webSrc).filter((w) => !known.has(w.en)));
  if (added) await copyKeepAsIs(sql);
  return added;
}

const glossaryFor = (lang: Lang): Record<string, string> => {
  const file = resolve(REPO, `scripts/ui-glossary-${lang}.json`);
  if (!existsSync(file)) return {};
  const { _note, ...terms } = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
  return terms;
};

export interface SeedJob {
  lang: Lang; check: boolean; state: "running" | "done" | "stopped" | "failed";
  total: number; done: number; stored: number; held: number; failed: number; tokens: number;
  startedAt: string; startedBy: string; finishedAt: string | null; message: string | null;
}

export class UiSeeder {
  job: SeedJob | null = null;
  private abort: AbortController | null = null;
  /** The last run's promise, for tests and shutdown. */
  finished: Promise<void> = Promise.resolve();

  async start(sql: Sql, o: { lang: Lang; check: boolean; by: string; chat: Chat; workers?: number }): Promise<SeedJob> {
    if (this.job?.state === "running") throw new IdentityError("seed_running", `${NAMES[this.job.lang]} is being seeded; wait for it or stop it`, 409);
    const job: SeedJob = { lang: o.lang, check: o.check, state: "running", total: 0, done: 0, stored: 0, held: 0, failed: 0, tokens: 0,
      startedAt: new Date().toISOString(), startedBy: o.by, finishedAt: null, message: null };
    this.job = job;                                  // claimed before the first await, so two presses cannot start two runs
    const abort = this.abort = new AbortController();
    try {
      await registerWords(sql);
      const missing = new Set(await missingWords(sql, o.lang, 10_000));
      const rows = (await sql<{ en: string; context: string | null }[]>`SELECT en, context FROM ui.uiwiki ORDER BY word_id`)
        .filter((r) => missing.has(r.en)).map((r) => ({ en: r.en, context: r.context ?? "" }));
      job.total = rows.length;
      this.finished = this.run(sql, job, batches(rows), o.chat, o.workers ?? 3, abort);
    } catch (e) {
      Object.assign(job, { state: "failed", finishedAt: new Date().toISOString(), message: "The words could not be read." });
      throw e;
    }
    return job;
  }

  stop(): void { this.abort?.abort(); }

  private async run(sql: Sql, job: SeedJob, queue: { en: string; context: string }[][], chat: Chat, workers: number, abort: AbortController) {
    const glossary = glossaryFor(job.lang);
    let refused: string | null = null;
    const worker = async () => {
      for (let batch = queue.shift(); batch && !abort.signal.aborted; batch = queue.shift()) {
        try {
          const r = await translateBatch(chat, job.lang, batch, glossary, job.check, abort.signal, (n) => { job.tokens += n; });
          const f = await fillTranslations(sql, job.lang, r.store);
          job.stored += f.stored; job.held += r.held + f.refused.length;
        } catch (e) {
          if (e instanceof ProviderRefused) { refused = e.message; abort.abort(); return; }
          if (abort.signal.aborted) return;
          job.failed += batch.length; job.message = (e as Error).message.slice(0, 200);
        }
        job.done += batch.length;
      }
    };
    await Promise.all(Array.from({ length: workers }, worker));
    job.state = refused ? "failed" : abort.signal.aborted ? "stopped" : job.total && job.failed === job.total ? "failed" : "done";
    job.message = refused ?? job.message;
    job.finishedAt = new Date().toISOString();
    console.log(`ui seed ${job.lang} by ${job.startedBy}: ${job.state}, ${job.stored} stored, ${job.held} held, ${job.failed} failed, ${job.tokens} tokens`);
  }
}

/** May this person seed the interface languages? A bound instance operator or platform operator of the deployment. */
export function canSeedLanguages(cell: Cell, tenant: string, principal: string, permissions: readonly string[]): boolean {
  const bound = (list: { tenant: string; principal: string }[]) => list.some((o) => o.tenant === tenant && o.principal === principal);
  return (bound(cell.instanceOperators) && permissions.includes("instance.manage")) || (bound(cell.platformOperators) && permissions.includes("settings.manage"));
}

type Who = (req: FastifyRequest, action: "self") => Promise<{ tenant: string; principal: string; member: { role: any } }>;

export function registerUiSeedRoutes(app: FastifyInstance, cell: Cell, who: Who, chatFor: (key: string) => Chat = sarvamChat) {
  const seeder = new UiSeeder();
  app.addHook("onClose", async () => { seeder.stop(); await seeder.finished; });
  const operator = async (req: FastifyRequest) => {
    const w = await who(req, "self");
    if (!canSeedLanguages(cell, w.tenant, w.principal, cell.identity.permissionsOf(w.tenant, w.principal, w.member.role)))
      throw new IdentityError("not_deployment_operator", "Only the person who runs this Q-Kuber deployment may seed its languages", 403);
    return w;
  };
  const keyFor = async (tenant: string) => (await cell.identity.keyStore.resolve(tenant, "SARVAM_API_KEY")) ?? (process.env.SARVAM_API_KEY?.trim() || null);
  const view = async (tenant: string) => {
    const sql = cell.wikiWriter();
    await registerWords(sql);
    const c = await coverage(sql);
    const languages = await Promise.all(TRANSLATED_LANGUAGES.map(async (code) => ({ code, name: NAMES[code], translated: c.byLanguage[code]!,
      missing: (await missingWords(sql, code, 10_000)).length })));
    return { total: c.total, languages, job: seeder.job, keyStored: !!(await keyFor(tenant)), tokensPerWord: TOKENS_PER_WORD };
  };
  type T = { Params: { tenant: string } };
  app.get<T>("/v1/tenants/:tenant/platform/languages", async (req) => view((await operator(req)).tenant));
  app.post<{ Params: { tenant: string; lang: string } }>("/v1/tenants/:tenant/platform/languages/:lang/seed", async (req) => {
    const { tenant, principal } = await operator(req);
    const lang = z.enum(TRANSLATED_LANGUAGES as [Lang, ...Lang[]]).parse(req.params.lang);
    const { check } = z.strictObject({ check: z.boolean().default(true) }).parse(req.body ?? {});
    const key = await keyFor(tenant);
    if (!key) throw new IdentityError("no_sarvam_key", "No Sarvam key is stored for this workspace (Settings → Admin → Keys)", 409);
    await seeder.start(cell.wikiWriter(), { lang, check, by: `${tenant}/${principal}`, chat: chatFor(key) });
    return view(tenant);
  });
  app.post<T>("/v1/tenants/:tenant/platform/languages/stop", async (req) => {
    const { tenant } = await operator(req);
    seeder.stop(); await seeder.finished;
    return view(tenant);
  });
}
