/**
 * Seeding a language on demand (laksh, 13 Dec 2026, after AyushPragya's admin page): the deployment's operator registers the
 * pages' words and translates the missing ones. The model is faked; nothing here leaves the process.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer, type Cell } from "@kuber/core";
import { ProviderRefused, UiSeeder, batches, canSeedLanguages, problemWith, sarvamChat, translateBatch, type Chat } from "../apps/core/src/ui-seed.ts";
import { uiWords } from "../apps/core/src/ui-words.ts";
import { addWords, uiStrings } from "../apps/core/src/ui-wiki.ts";
import { navSections, type Shell } from "../apps/web/src/lib/shell.ts";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell } from "./helpers.ts";

let cell: Cell, stop: () => Promise<void>;
beforeAll(async () => { ({ cell, stop } = await startCell({ value: "2026-12-13" })); }, 120_000);
afterAll(async () => { await stop?.(); });

type Item = { id: string; en?: string; text?: string; back?: string };
/** Answers as the model would: Tamil for each word, the back-translation, then "ok" unless the word is named as wrong. */
const fake = (wrong: string[] = []): Chat => async (system, items) => {
  const out = Object.fromEntries((items as Item[]).map((i) => [i.id,
    system.startsWith("You check") ? (wrong.includes(i.en!) ? "problem: different sense" : "ok") : system.startsWith("Translate each") ? "back" : `தமிழ் ${(i.en!.match(/\d+|₹/g) ?? []).join(" ")}`]));
  return { text: JSON.stringify(out), tokens: 10 };
};

describe("the words to translate", () => {
  it("are read from the pages and the menu", () => {
    const words = uiWords("apps/web/src");
    const en = new Set(words.map((w) => w.en));
    for (const w of ["Interface languages", "Seed translations", "Trial balance", "Statement of Affairs"]) expect(en).toContain(w);
    expect(en).not.toContain("தமிழ்");
    expect(words.length).toBeGreaterThan(2000);
  });
});

describe("checks before a word is stored", () => {
  it("wants the script, the numbers and the typed values, and no English", () => {
    expect(problemWith("ta", "Save", "சேமி")).toBeNull();
    expect(problemWith("ta", "Save", "Save")).toBe("not in Tamil script");
    expect(problemWith("ta", "Save", "சேமி Save")).toBe("English left in");
    expect(problemWith("ta", "GST for 30 days", "30 நாட்களுக்கு GST")).toBeNull();
    expect(problemWith("ta", "Due in 30 days", "நாட்களில்")).toBe("lost 30");
    expect(problemWith("ta", "e.g. no-reply@yourcompany.in", "எ.கா. நோ-ரிப்ளை")).toMatch(/typed value/);
    expect(problemWith("ta", "Save", undefined)).toBe("no translation");
  });
  it("holds back what the meaning check rejects, and keeps it when the check is off", async () => {
    const words = [{ en: "Stock", context: "menu name" }, { en: "Save", context: "routes/x" }];
    const signal = new AbortController().signal;
    const checked = await translateBatch(fake(["Stock"]), "ta", words, {}, true, signal, () => undefined);
    expect([Object.keys(checked.store), checked.held]).toEqual([["Save"], 1]);
    const unchecked = await translateBatch(fake(["Stock"]), "ta", words, {}, false, signal, () => undefined);
    expect([Object.keys(unchecked.store), unchecked.held]).toEqual([["Stock", "Save"], 0]);
  });
  it("batches by count and size", () => {
    expect(batches(Array.from({ length: 30 }, (_, i) => ({ en: `w${i}` }))).map((b) => b.length)).toEqual([25, 5]);
    expect(batches([{ en: "a".repeat(2000) }, { en: "b".repeat(300) }]).length).toBe(2);
  });
  it("stops on a refused key without repeating it, and retries a busy server", async () => {
    const signal = new AbortController().signal;
    const refuse = sarvamChat("secret-key", (async () => new Response("secret-key", { status: 401 })) as typeof fetch, [1]);
    await expect(refuse("s", [], signal)).rejects.toThrow(ProviderRefused);
    await expect(refuse("s", [], signal)).rejects.not.toThrow(/secret-key/);
    let calls = 0;
    const busy = sarvamChat("k", (async () => ++calls === 1 ? new Response("", { status: 503 })
      : Response.json({ choices: [{ message: { content: "{}" } }], usage: { total_tokens: 7 } })) as typeof fetch, [1]);
    expect(await busy("s", [], signal)).toEqual({ text: "{}", tokens: 7 });
  });
});

describe("a seeding run", () => {
  it("registers the pages' words, fills only what is missing, and one runs at a time", async () => {
    const sql = cell.wikiWriter(), seeder = new UiSeeder();
    await addWords(sql, [{ en: "Seed test word" }]);
    const job = await seeder.start(sql, { lang: "ta", check: true, by: "kuber/system_owner:one", chat: fake(["Seed test word"]) });
    await expect(seeder.start(sql, { lang: "hi", check: true, by: "x", chat: fake() })).rejects.toThrow(/being seeded/);
    await seeder.finished;
    expect(job).toMatchObject({ state: "done", failed: 0, held: expect.any(Number) });
    expect(job.total).toBeGreaterThan(2000);
    expect(job.done).toBe(job.total);
    expect(job.stored + job.held).toBe(job.total);
    const ta = await uiStrings(cell.sql, "ta");
    expect(ta["Kuber"]).toBe("குபேர்");                       // an existing word is not replaced
    expect(ta["Seed test word"]).toBeUndefined();
    expect(ta["Interface languages"]).toContain("தமிழ்");
    const again = await seeder.start(sql, { lang: "ta", check: false, by: "x", chat: fake() });
    await seeder.finished;
    expect(again.total).toBe(job.held);
  }, 120_000);
  it("ends as failed when the provider refuses, and can be stopped", async () => {
    const sql = cell.wikiWriter(), seeder = new UiSeeder();
    const refused = await seeder.start(sql, { lang: "hi", check: false, by: "x", chat: async () => { throw new ProviderRefused("Sarvam refused the request (HTTP 402)."); } });
    await seeder.finished;
    expect(refused).toMatchObject({ state: "failed", stored: 0, message: expect.stringContaining("402") });
    const slow = await seeder.start(sql, { lang: "hi", check: false, by: "x",
      chat: (_s, _i, signal) => new Promise((_r, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))) });
    seeder.stop(); await seeder.finished;
    expect(slow).toMatchObject({ state: "stopped", stored: 0, failed: 0 });
  }, 120_000);
});

describe("who may seed", () => {
  const me = { tenant: "kuber", principal: "system_owner:one" };
  const deployment = { instanceOperators: [me], platformOperators: [{ tenant: "ops", principal: "admin:pat" }] } as unknown as Cell;
  it("is a bound operator with the matching permission, never an ordinary workspace admin", () => {
    expect(canSeedLanguages(deployment, "kuber", "system_owner:one", ["instance.manage"])).toBe(true);
    expect(canSeedLanguages(deployment, "ops", "admin:pat", ["settings.manage"])).toBe(true);
    expect(canSeedLanguages(deployment, "acme", "superuser:root", ["settings.manage", "instance.manage"])).toBe(false);
    expect(canSeedLanguages(deployment, "kuber", "system_owner:two", ["instance.manage"])).toBe(false);
  });
  it("is the only one shown the menu item", () => {
    const shell = (languageAdmin: boolean) => ({ permissions: ["read"], languageAdmin }) as unknown as Shell;
    const has = (s: Shell) => navSections(s).some((g) => g.items.some((i) => i.href === "/settings/languages"));
    expect([has(shell(true)), has(shell(false))]).toEqual([true, false]);
  });
});

describe("the routes", () => {
  it("open only to the deployment's operator, and do not start without a key", async () => {
    await enrol(cell, "kuber", ["system_owner:one"]);
    await enrol(cell, "acme", ["superuser:root"]);
    cell.instanceOperators = [{ tenant: "kuber", principal: "system_owner:one" }];
    const app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET } });
    const send = signedInject(app);
    const url = (t: string) => `/v1/tenants/${t}/platform/languages`;
    const other = await send({ method: "GET", url: url("acme"), tenant: "acme", principal: "superuser:root" });
    expect([other.statusCode, other.json().code ?? other.json().error]).toEqual([403, expect.anything()]);
    const seen = await send({ method: "GET", url: url("kuber"), tenant: "kuber", principal: "system_owner:one" });
    expect(seen.statusCode).toBe(200);
    expect(seen.json()).toMatchObject({ keyStored: false, job: null });
    expect(seen.json().languages.map((l: { code: string }) => l.code)).toEqual(["hi", "ta", "te", "kn", "ml", "mr", "bn", "gu"]);
    const me = await send({ method: "GET", url: "/v1/tenants/kuber/me", tenant: "kuber", principal: "system_owner:one" });
    expect(me.json().languageAdmin).toBe(true);
    const seed = await send({ method: "POST", url: `${url("kuber")}/ta/seed`, tenant: "kuber", principal: "system_owner:one", payload: { check: true } });
    expect(seed.statusCode).toBe(409);
    await app.close();
  }, 120_000);
});
