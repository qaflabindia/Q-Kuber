/**
 * Every page in the navigation menu at phone width (390 x 844, an iPhone in portrait), in a real browser against
 * the built web app and an in-process core on the isolated test database. Synthetic data only.
 *
 *   cd apps/web && npx vite build
 *   KUBER_E2E=1 npx vitest run tests/web-mobile-layout.test.ts
 *   KUBER_SHOTS=<dir>      also saves a full-page screenshot of each page
 *   KUBER_LAYOUT_REPORT=<file>  writes every page's measurements as JSON (for review; the test still asserts)
 *
 * On a phone a page must:
 *  - never scroll sideways;
 *  - show every table column without sideways scrolling (wide tables become one card per row);
 *  - keep text and controls inside their cards;
 *  - not lay controls over each other;
 *  - keep page titles at a phone size.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { createCipheriv, hkdfSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Browser, BrowserContext } from "playwright";
import { buildServer, type Cell } from "@kuber/core";
import { uuid } from "@kuber/contracts";
import { BILL_DIM, DOC_DIM, DUE_DIM } from "@kuber/gl";
import { CORE_AUTH_SECRET, enrol, startCell } from "./helpers.ts";

const ROOT = join(import.meta.dirname, "..");
const BUILD = join(ROOT, "apps/web/build/index.js");
const enabled = process.env.KUBER_E2E === "1" && existsSync(BUILD);
const T = "web-mobile", B = "main", TODAY = "2026-11-18";
const SUPER = "superuser:sam", CONTROLLER = "controller:asha", STAFF = "staff:dev";
const SECRET = "isolated-web-mobile-session-secret-2026";

/** Every page reachable from the navigation menu, plus the help centre and Canvas. */
export const MENU_PAGES = [
  "/", "/record", "/cfo", "/inbox", "/review", "/confirm", "/journals", "/schedules", "/ledger", "/accounts", "/parties", "/assets",
  "/stock", "/funds", "/import", "/scan",
  "/payables", "/receivables", "/tax", "/bank", "/fx-rates", "/loans", "/sales", "/purchasing", "/investments", "/cash", "/close", "/incidents",
  "/valuations", "/budgets", "/analysis", "/allocations",
  "/statements", "/reports/profit-and-loss", "/reports/balance-sheet", "/reports/trial-balance", "/reports/account-groups",
  "/reports/consolidation", "/reports/cash-flow", "/reports/fund-flow", "/reports/management-pack", "/reports/group", "/reports/runs", "/reports/writer",
  "/centres",
  "/settings", "/settings/members", "/settings/organisation", "/settings/authority", "/settings/access-review", "/settings/licence",
  "/settings/centres", "/orchestrator", "/settings/development", "/settings/tools", "/settings/triggers", "/settings/skills", "/settings/admin",
  "/migration", "/settings/account", "/help", "/help/finance-questions", "/help/appearance",
];

let cell: Cell, stop: () => Promise<void>, core: ReturnType<typeof buildServer>, web: ChildProcess | undefined, browser: Browser | undefined, origin = "";
let ctx: BrowserContext | undefined;

function cookieFor(principal: string) {
  const value = { tenant: T, principal, role: principal.split(":")[0], books: null, name: principal, book: B, sid: randomBytes(24).toString("base64url"), issuedAt: Date.now() };
  const nonce = randomBytes(12), key = Buffer.from(hkdfSync("sha256", SECRET, "kuber-web", "session-cookie/v1", 32));
  const c = createCipheriv("aes-256-gcm", key, nonce); c.setAAD(Buffer.from("kuber_session|v2"));
  const body = Buffer.concat([c.update(JSON.stringify(value)), c.final()]);
  return "v1." + Buffer.concat([nonce, body, c.getAuthTag()]).toString("base64url");
}
const freePort = async () => {
  const s = createServer(); await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port; await new Promise<void>((r) => s.close(() => r())); return port;
};

/** Measured in the page (a string: this Node-typed file has no DOM types). */
const MEASURE = String.raw`(() => {
  const W = innerWidth, out = { sideways: 0, clippedTables: [], outsideCard: [], overlaps: [], cramped: [], h1: 0, text: 0, firstTop: 0 };
  out.sideways = Math.max(0, document.documentElement.scrollWidth - W);
  const main = document.querySelector("main") || document.body;
  const visible = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
  const label = (e) => { const t = (e.getAttribute("aria-label") || e.textContent || e.getAttribute("placeholder") || e.getAttribute("name") || "").trim().replace(/\s+/g, " "); return e.tagName.toLowerCase() + (t ? " '" + t.slice(0, 40) + "'" : ""); };
  for (const t of main.querySelectorAll("table")) {
    if (!visible(t)) continue;
    let p = t.parentElement, box = null;
    while (p && p !== document.body) { const o = getComputedStyle(p).overflowX; if (o === "auto" || o === "scroll" || o === "hidden") { box = p; break; } p = p.parentElement; }
    const limit = box ? box.getBoundingClientRect().right : W;
    const right = t.getBoundingClientRect().right;
    if (right > limit + 1 || t.scrollWidth > t.clientWidth + 1) {
      const head = [...t.querySelectorAll("thead th")].map((th) => th.textContent.trim()).filter(Boolean).slice(0, 6).join(" | ");
      // Name the widest thing inside, so a table that overflows itself (not the screen) is easy to trace.
      const wide = [...t.querySelectorAll("*")].map((c) => [c, c.getBoundingClientRect().right]).sort((x, y) => y[1] - x[1])[0];
      out.clippedTables.push((head || label(t)) + " (" + Math.round(right - limit) + "px hidden; widest: " + (wide ? label(wide[0]).slice(0, 60) + " ends at " + Math.round(wide[1]) : "-") + ")");
    }
  }
  const cards = [...main.querySelectorAll(".panel, .card, .sc, section, article, form, fieldset")].filter(visible);
  const inScroller = (e) => { for (let p = e.parentElement; p && p !== main; p = p.parentElement) { const o = getComputedStyle(p).overflowX; if (o === "auto" || o === "scroll") return true; } return false; };
  for (const e of main.querySelectorAll("*")) {
    if (!visible(e) || e.children.length > 0 && !["INPUT", "SELECT", "BUTTON", "TEXTAREA", "A"].includes(e.tagName) && e.querySelector("*:not(br):not(b):not(strong):not(em):not(span)")) continue;
    if (inScroller(e) || e.closest("svg")) continue;
    const r = e.getBoundingClientRect();
    if (r.right > W + 1) { out.outsideCard.push(label(e) + " past the screen by " + Math.round(r.right - W) + "px"); continue; }
    const card = cards.filter((c) => c !== e && c.contains(e)).pop();
    if (card) { const cr = card.getBoundingClientRect(); if (r.right > cr.right + 1 || r.left < cr.left - 1) out.outsideCard.push(label(e) + " outside its card by " + Math.round(Math.max(r.right - cr.right, cr.left - r.left)) + "px"); }
    // Text and controls must not touch the edge of a bordered card.
    const panel = e.closest(".panel");
    if (panel && panel !== e && (e.textContent || "").trim() !== "" || panel && ["INPUT", "SELECT", "TEXTAREA", "BUTTON"].includes(e.tagName)) {
      const pr = panel.getBoundingClientRect();
      // A full-width list row with its own inner padding is fine: measure where its content starts and ends.
      const es = getComputedStyle(e), inL = r.left + parseFloat(es.paddingLeft), inR = r.right - parseFloat(es.paddingRight);
      if (inL - pr.left < 6 || pr.right - inR < 6 && r.width > 40) out.outsideCard.push(label(e) + " touches the card edge");
    }
  }
  const controls = [...main.querySelectorAll("input:not([type=hidden]):not([type=checkbox]):not([type=radio]), select, textarea, button, .btn")].filter(visible).filter((e) => !inScroller(e))
    // Not rendered (inside a closed <details>), or floating on purpose (a sticky composer over the page as it scrolls).
    .filter((e) => !e.closest("details:not([open]) > :not(summary)"))
    .filter((e) => { for (let p = e; p && p !== main; p = p.parentElement) { const pos = getComputedStyle(p).position; if (pos === "sticky" || pos === "fixed") return false; } return true; });
  for (let i = 0; i < controls.length; i++) for (let j = i + 1; j < controls.length; j++) {
    const a = controls[i].getBoundingClientRect(), b = controls[j].getBoundingClientRect();
    if (controls[i].contains(controls[j]) || controls[j].contains(controls[i])) continue;
    const x = Math.min(a.right, b.right) - Math.max(a.left, b.left), y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    if (x > 4 && y > 4) out.overlaps.push(label(controls[i]) + " over " + label(controls[j]));
  }
  for (const e of controls) {
    if (!["INPUT", "SELECT", "TEXTAREA"].includes(e.tagName)) continue;
    const w = e.getBoundingClientRect().width;
    if (w < 110 && e.type !== "number" && e.type !== "color") out.cramped.push(label(e) + " " + Math.round(w) + "px wide");
  }
  const h1 = main.querySelector("h1"); if (h1) out.h1 = parseFloat(getComputedStyle(h1).fontSize);
  out.text = (main.innerText || "").trim().length;
  out.firstTop = (() => { const f = [...main.children].find(visible); return f ? Math.round(f.getBoundingClientRect().top + scrollY) : 0; })();
  for (const k of ["outsideCard", "overlaps", "cramped"]) out[k] = [...new Set(out[k])].slice(0, 12);
  return out;
})()`;

describe.skipIf(!enabled)("every menu page on a phone", () => {
  beforeAll(async () => {
    ({ cell, stop } = await startCell({ value: TODAY }, { baselineComponents: true }));
    await enrol(cell, T, [SUPER, CONTROLLER, STAFF]);
    await cell.gl.openBook(T, B, T, "freelancer", SUPER);
    const entity = (await cell.gl.state(T, B)).entityId;
    // Long names: the case that pushes values out of narrow cells.
    const customers = [["c-bluepeak", "Bluepeak Cooling Systems Private Limited"], ["c-copperleaf", "Copperleaf Automation and Controls LLP"], ["c-aster", "Aster Field Services Pvt Ltd"]];
    const suppliers = [["v-vectra", "Vectra Sensor Components LLP"], ["v-harbour", "Harbour Instrument Components Private Limited"]];
    for (const [partyId, name] of customers) await cell.parties.register(T, CONTROLLER, { partyId: partyId!, entityId: entity, name: name!, kind: "customer", effectiveFrom: "2026-04-01", terms: { creditDays: 30 } });
    for (const [partyId, name] of suppliers) await cell.parties.register(T, CONTROLLER, { partyId: partyId!, entityId: entity, name: name!, kind: "vendor", effectiveFrom: "2026-04-01", terms: { creditDays: 30 } });
    const post = (date: string, narration: string, voucherType: string, lines: { accountId: string; amount: string; partyId?: string; dimensions?: Record<string, string> }[]) =>
      cell.gl.execute(T, B, { kind: "PostJournal", journalId: uuid(), txnDate: date, narration, voucherType, lines: lines.map((l) => ({ dimensions: {}, ...l })) }, { principal: SUPER });
    await post("2026-04-01", "Opening bank balance", "opening", [{ accountId: "BANK", amount: "2880259976" }, { accountId: "OPENING", amount: "-2880259976" }]);
    let n = 1;
    for (const [month, day] of [["2026-07", "01"], ["2026-08", "01"], ["2026-09", "15"], ["2026-10", "20"]] as const) {
      for (const [partyId] of customers) {
        const doc = `APS/26-27/${String(n++).padStart(4, "0")}`, date = `${month}-${day}`, due = `${month}-28`;
        await post(date, `Engineering and systems support recharge, maintenance and calibration (${doc})`, "sales",
          [{ accountId: "DEBTORS", amount: "32082742", partyId, dimensions: { [DOC_DIM]: doc, [DUE_DIM]: due } }, { accountId: "FEES", amount: "-32082742" }]);
      }
      for (const [partyId] of suppliers) {
        const doc = `VSC-2026${month.slice(5)}-${n++}`, date = `${month}-${day}`, due = `${month}-28`;
        const bill = await post(date, `Sensor modules and calibration kits (${doc})`, "purchase",
          [{ accountId: "BIZEXP", amount: "16230208" }, { accountId: "CREDITORS", amount: "-16230208", partyId, dimensions: { [DOC_DIM]: doc, [DUE_DIM]: due } }]);
        void bill; void BILL_DIM;
      }
      await post(`${month}-25`, "Salaries and wages for field engineers and dispatch", "payment", [{ accountId: "BIZEXP", amount: "186600000" }, { accountId: "BANK", amount: "-186600000" }]);
    }
    await cell.settle();
    core = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET }, clock: () => TODAY });
    const address = await core.listen({ port: 0, host: "127.0.0.1" });
    const port = await freePort();
    origin = `http://localhost:${port}`;
    web = spawn(process.execPath, [BUILD], { env: { PATH: process.env.PATH, CORE_URL: address, CORE_AUTH_SECRET, SESSION_SECRET: SECRET, ORIGIN: origin, HOST: "127.0.0.1", PORT: String(port), NODE_ENV: "production" }, stdio: ["ignore", "pipe", "pipe"] });
    let logs = ""; web.stdout?.on("data", (c) => (logs += c)); web.stderr?.on("data", (c) => (logs += c));
    let ready = false;
    for (let i = 0; i < 150 && !ready; i++) { try { ready = (await fetch(`${origin}/signin`)).ok; } catch { /* starting */ } if (!ready) await new Promise((r) => setTimeout(r, 100)); }
    if (!ready) throw new Error(`web did not start: ${logs.slice(-2000)}`);
    const { chromium } = await import("playwright");
    browser = await chromium.launch().catch(() => chromium.launch({ channel: "chrome" }));
    ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await ctx.addCookies([{ name: "kuber_session", value: cookieFor(SUPER), url: origin, httpOnly: true, sameSite: "Strict" }]);
    await ctx.addInitScript(() => { localStorage.setItem("kuber.tour.auto", "0"); localStorage.setItem("kuber.theme", "light"); });
    ctx.setDefaultTimeout(10_000);
  }, 240_000);
  afterAll(async () => { await browser?.close(); web?.kill("SIGTERM"); await core?.close(); await stop?.(); });

  it("keeps voucher columns and crore-sized totals aligned with parties and both centres", async () => {
    const page = await ctx!.newPage();
    await page.emulateMedia({ reducedMotion: "reduce" }); // Measure the settled rail when changing widths.
    await page.addInitScript(() => localStorage.setItem("kuber.nav.collapsed", "1"));
    await page.setViewportSize({ width: 1450, height: 900 });
    await page.goto(origin + "/record?type=purchase", { waitUntil: "networkidle" });
    await page.getByLabel("Narration").fill("Engineering services, December");
    await page.getByLabel("Account, line 1").selectOption("BIZEXP");
    await page.getByLabel("Party, line 3").selectOption("v-vectra");
    await page.getByLabel("Debit, line 1").fill("1,07,45,086.00");
    await page.getByLabel("Debit, line 2").fill("19,34,115.48");
    await page.getByLabel("Credit, line 3").fill("1,26,79,201.48");
    await page.getByText("Balanced", { exact: true }).waitFor();
    expect(await page.getByLabel(/^(cost|profit) centre, line/i).count()).toBe(6);

    for (const width of [1450, 1024, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const { sideways, overlaps, outsideCard } = await page.evaluate(MEASURE) as { sideways: number; overlaps: string[]; outsideCard: string[] };
      if (process.env.KUBER_SHOTS) {
        mkdirSync(process.env.KUBER_SHOTS, { recursive: true });
        await page.screenshot({ path: join(process.env.KUBER_SHOTS, `voucher-${width}.png`), fullPage: true, scale: "css" });
      }
      expect({ sideways, overlaps, outsideCard }, String(width)).toEqual({ sideways: 0, overlaps: [], outsideCard: [] });
      const amounts = page.locator(".voucher .amt, .voucher .tot");
      expect(await amounts.evaluateAll(els => els.every(e => e.scrollWidth <= e.clientWidth + 1)), String(width)).toBe(true);
      if (width >= 768) {
        for (const [index, side] of ["Debit", "Credit"].entries()) {
          const heading = await page.getByRole("columnheader", { name: side }).boundingBox();
          const field = await page.getByLabel(side + ", line 3").boundingBox();
          const total = await page.locator(".voucher .tot").nth(index).boundingBox();
          expect(heading!.x).toBeCloseTo(field!.x, 0);
          expect(total!.x).toBeCloseTo(field!.x, 0);
          expect(total!.width).toBeCloseTo(field!.width, 0);
        }
        const remove = await page.getByLabel("Remove line 3").boundingBox();
        const memo = await page.getByLabel("Memo, line 3").boundingBox();
        expect(remove!.x).toBeGreaterThan(memo!.x + memo!.width);
        expect(remove!.y + remove!.height / 2).toBeCloseTo(memo!.y + memo!.height / 2, 0);
      }
    }
    // The controls that only appear during editing must also fit on a phone.
    await page.getByLabel("Credit, line 3").fill("");
    await page.getByRole("button", { name: "Balance", exact: true }).last().click();
    expect(await page.getByLabel("Credit, line 3").inputValue()).toBe("1,26,79,201.48");
    await page.getByRole("button", { name: "FX", exact: true }).click();
    await page.getByLabel("USD amount, line 3").fill("12000");
    await page.getByLabel("Rate, line 3").fill("83.50");
    expect(await page.evaluate(MEASURE)).toMatchObject({ sideways: 0, overlaps: [], outsideCard: [] });
    await page.close();
  });

  it("every menu page fits an iPhone screen: no sideways scrolling, no hidden columns, nothing outside its card or overlapping", async () => {
    const shots = process.env.KUBER_SHOTS, report: Record<string, unknown> = {};
    if (shots) mkdirSync(shots, { recursive: true });
    const page = await ctx!.newPage();
    const problems: string[] = [];
    let errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message.slice(0, 200)));
    page.on("console", (m) => { if (m.type() === "error") errors.push(m.text().slice(0, 200)); });
    const only = process.env.KUBER_LAYOUT_ONLY?.split(",");
    for (const path of only ?? MENU_PAGES) {
      errors = [];
      const res = await page.goto(`${origin}${path}`, { waitUntil: "networkidle" }).catch(() => null);
      const status = res?.status() ?? 0;
      if (status !== 200) { report[path] = { status }; continue; }
      const m = await page.evaluate(MEASURE) as { sideways: number; clippedTables: string[]; outsideCard: string[]; overlaps: string[]; cramped: string[]; h1: number; text: number; firstTop: number };
      report[path] = { ...m, errors: [...errors] };
      for (const e of errors) problems.push(`${path}: page error: ${e}`);
      if (shots) await page.screenshot({ path: join(shots, `${path === "/" ? "canvas" : path.slice(1).replaceAll("/", "-")}.png`), fullPage: true });
      if (m.sideways) problems.push(`${path}: page scrolls sideways by ${m.sideways}px`);
      for (const t of m.clippedTables) problems.push(`${path}: table cut off: ${t}`);
      for (const e of m.outsideCard) problems.push(`${path}: ${e}`);
      for (const o of m.overlaps) problems.push(`${path}: overlap: ${o}`);
      if (m.h1 > 34) problems.push(`${path}: title is ${m.h1}px`);
      if (m.text < 40) problems.push(`${path}: page is blank`);
    }
    if (process.env.KUBER_LAYOUT_REPORT) writeFileSync(process.env.KUBER_LAYOUT_REPORT, JSON.stringify(report, null, 2));
    await page.close();
    expect(problems).toEqual([]);
  }, 600_000);
});
