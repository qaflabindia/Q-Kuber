/**
 * The UI wiki (laksh, 12 Dec 2026): interface words in a shared table, one column per language, read once and cached,
 * English as the fallback. Tenant requests read it; only the owner and system roles write it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import type { Cell } from "@kuber/core";
import { KEEP_AS_IS, UI_LANGUAGES, addWords, copyKeepAsIs, coverage, fillTranslations, inScript, missingWords, pickLanguage, registerUiWikiRoutes, uiStrings } from "../apps/core/src/ui-wiki.ts";
import { LANGS, pickLang, translate } from "../apps/web/src/lib/i18n.ts";
import { startCell } from "./helpers.ts";

let cell: Cell, stop: () => Promise<void>, owner: ReturnType<typeof postgres>;
beforeAll(async () => {
  const started = await startCell({ value: "2026-12-12" });
  ({ cell, stop } = started);
  owner = postgres(started.db.ownerUrl, { max: 1, onnotice: () => undefined });
});
afterAll(async () => { await owner?.end(); await stop?.(); });

describe("the wiki table", () => {
  it("starts with the brand words in every language, and English needs no map", async () => {
    expect((await uiStrings(cell.sql, "ta"))["Kuber"]).toBe("குபேர்");
    expect((await uiStrings(cell.sql, "hi"))["The quantum accountant"]).toBe("क्वांटम लेखाकार");
    expect(await uiStrings(cell.sql, "en")).toEqual({});
    const c = await coverage(owner);
    for (const l of UI_LANGUAGES.filter((x) => x !== "en")) expect(c.byLanguage[l]).toBeGreaterThanOrEqual(3);
  });
  it("a word with no translation is listed as missing, filled once, and then served", async () => {
    expect(await addWords(owner, [{ en: "Approve payment", context: "button" }])).toBe(1);
    expect(await addWords(owner, [{ en: "Approve payment" }])).toBe(0);
    expect(await missingWords(owner, "ta")).toContain("Approve payment");
    expect(await fillTranslations(owner, "ta", { "Approve payment": "கட்டணத்தை அங்கீகரி" })).toEqual({ stored: 1, refused: [] });
    expect((await uiStrings(cell.sql, "ta"))["Approve payment"]).toBe("கட்டணத்தை அங்கீகரி");
    expect(await missingWords(owner, "ta")).not.toContain("Approve payment");
    expect((await uiStrings(cell.sql, "hi"))["Approve payment"]).toBeUndefined();   // other languages stay English until filled
  });
  it("keeps an existing translation unless told to overwrite, and refuses the wrong script", async () => {
    expect((await fillTranslations(owner, "ta", { "Approve payment": "வேறு" })).stored).toBe(0);
    expect((await fillTranslations(owner, "ta", { "Approve payment": "வேறு" }, true)).stored).toBe(1);
    const r = await fillTranslations(owner, "ta", { "Approve payment": "Approve payment" }, true);
    expect(r).toEqual({ stored: 0, refused: ["Approve payment"] });
    expect((await uiStrings(cell.sql, "ta"))["Approve payment"]).toBe("வேறு");
    expect(inScript("hi", "2026")).toBe(true);        // digits carry no script
    expect(inScript("hi", "क्वांटम")).toBe(true);
    expect(inScript("hi", "quantum")).toBe(false);
  });
  it("technical tokens are copied into every language, labels in capitals are left for translation", async () => {
    await addWords(owner, [{ en: "CSV" }, { en: "80G" }, { en: "SHA-256" }, { en: "WORKSPACE" }, { en: "Save" }]);
    expect(await copyKeepAsIs(owner)).toBe(3);
    expect(await copyKeepAsIs(owner)).toBe(0);                       // nothing left to copy
    for (const l of ["hi", "ta", "gu"] as const) {
      const w = await uiStrings(cell.sql, l);
      expect([w["CSV"], w["80G"], w["SHA-256"]]).toEqual(["CSV", "80G", "SHA-256"]);
      expect(w["WORKSPACE"]).toBeUndefined(); expect(w["Save"]).toBeUndefined();
    }
    const missing = await missingWords(owner, "mr");
    expect(missing).toEqual(expect.arrayContaining(["WORKSPACE", "Save"]));
    expect(missing).not.toContain("CSV");
    expect(KEEP_AS_IS).toContain("[0-9]");
  });
  it("tenant requests cannot write the shared words", async () => {
    await expect(cell.sql`UPDATE ui.uiwiki SET hi = 'x' WHERE en = 'Kuber'`).rejects.toThrow(/permission denied/);
    await expect(cell.sql`INSERT INTO ui.uiwiki (en) VALUES ('Sneaky')`).rejects.toThrow(/permission denied/);
  });
});

describe("the public route and language choice", () => {
  it("serves one language's words, cacheable, English for anything unknown", async () => {
    let handler: (req: unknown, reply: unknown) => Promise<unknown> = async () => undefined;
    registerUiWikiRoutes({ get: (_p, h) => { handler = h as typeof handler; } }, cell.sql);
    const sent: { headers: Record<string, string>; body?: { lang: string; words: Record<string, string> } } = { headers: {} };
    const reply = { header(k: string, v: string) { sent.headers[k] = v; return reply; }, send(b: typeof sent.body) { sent.body = b; return b; } };
    await handler({ query: { lang: "gu" } }, reply);
    expect(sent.body!.lang).toBe("gu"); expect(sent.body!.words["Kuber"]).toBe("કુબેર"); expect(sent.headers["cache-control"]).toMatch(/max-age/);
    await handler({ query: { lang: "xx" } }, reply);
    expect(sent.body).toMatchObject({ lang: "en", words: {} });
  });
  it("picks the language from the choice, then the browser, and falls back to English", () => {
    expect(pickLanguage("ta", "hi")).toBe("ta");
    expect(pickLanguage(undefined, "kn-IN,en;q=0.8")).toBe("kn");
    expect(pickLanguage("zz", "fr-FR")).toBe("en");
    expect(pickLang(undefined, "ml")).toBe("ml");
    expect(LANGS.map((l) => l.code)).toEqual([...UI_LANGUAGES]);   // the web list and the core list stay together
    expect(translate({ Kuber: "कुबेर" }, "Kuber")).toBe("कुबेर");
    expect(translate({ Kuber: "कुबेर" }, "Other")).toBe("Other");
  });
});
