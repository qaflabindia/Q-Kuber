/**
 * Browser UI tests (Playwright, real Chromium) against the built web app and an in-process core on the isolated
 * test database. Synthetic data only; never touches a live tenant. Each person signs in with their own session
 * cookie (passkeys need a real authenticator), so maker-checker is exercised across real browser sessions.
 *
 *   cd apps/web && npx vite build          (once, or after web changes)
 *   KUBER_E2E=1 npx vitest run tests/web-ui-e2e.test.ts
 *
 * Covered: the sign-in page; a voucher entered and checked; a recurring journal defined by one person and its
 * approval prepared by another; report runs prepared, reviewed and issued by three different people; a financial
 * incident recorded by one person and closed by another; an access-review decision; the group consolidation page;
 * the new pages at phone width without horizontal scrolling; and the Orchestrator board from desktop to phone width. A plan's final commit is signed with a passkey and
 * is covered by the core tests, not here.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { createCipheriv, hkdfSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Browser, BrowserContext, Page } from "playwright";
import { buildServer, type Cell } from "@kuber/core";
import { Orchestrator } from "../apps/core/src/orchestrator/index.ts";
import { uuid } from "@kuber/contracts";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell } from "./helpers.ts";

const ROOT = join(import.meta.dirname, "..");
const BUILD = join(ROOT, "apps/web/build/index.js");
const enabled = process.env.KUBER_E2E === "1" && existsSync(BUILD);
const T = "web-e2e", B = "main", TODAY = "2026-11-16";
const LONG = "superuser:venkataraghavan-subramanian-iyer";
const SUPER = "superuser:sam", STAFF = "staff:dev", TREASURER = "treasurer:mira", CONTROLLER = "controller:asha";
const SECRET = "isolated-web-e2e-session-secret-2026-11";

let cell: Cell, stop: () => Promise<void>, core: ReturnType<typeof buildServer>, tasks: Orchestrator, web: ChildProcess | undefined, browser: Browser | undefined, origin = "";
const contexts = new Map<string, BrowserContext>();

/** The web app's encrypted session cookie for `principal` (the format apps/web/src/lib/server/session.ts reads). */
function cookieFor(principal: string) {
  const value = { tenant: T, principal, role: principal.split(":")[0], books: null, name: principal, book: B, sid: randomBytes(24).toString("base64url"), issuedAt: Date.now() };
  const nonce = randomBytes(12), key = Buffer.from(hkdfSync("sha256", SECRET, "kuber-web", "session-cookie/v1", 32));
  const c = createCipheriv("aes-256-gcm", key, nonce); c.setAAD(Buffer.from("kuber_session|v2"));
  const body = Buffer.concat([c.update(JSON.stringify(value)), c.final()]);
  return "v1." + Buffer.concat([nonce, body, c.getAuthTag()]).toString("base64url");
}
async function as(principal: string): Promise<Page> {
  let ctx = contexts.get(principal);
  if (!ctx) {
    ctx = await browser!.newContext({ viewport: { width: 1440, height: 1000 } });
    await ctx.addCookies([{ name: "kuber_session", value: cookieFor(principal), url: origin, httpOnly: true, sameSite: "Strict" }]);
    await ctx.addInitScript(() => localStorage.setItem("kuber.tour.auto", "0"));
    ctx.setDefaultTimeout(8_000);
    contexts.set(principal, ctx);
  }
  return ctx.newPage();
}
const freePort = async () => {
  const s = createServer(); await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port; await new Promise<void>((r) => s.close(() => r())); return port;
};

describe.skipIf(!enabled)("web UI in a real browser", () => {
  beforeAll(async () => {
    ({ cell, stop } = await startCell({ value: TODAY }));
    await enrol(cell, T, [SUPER, STAFF, TREASURER, CONTROLLER, LONG]);
    await cell.gl.openBook(T, B, T, "freelancer", SUPER);
    for (const [date, amount] of [["2026-10-05", "1500000"], ["2026-11-03", "250000"]] as const)
      await cell.gl.execute(T, B, { kind: "PostJournal", journalId: uuid(), txnDate: date, narration: "Synthetic office expense", voucherType: "journal",
        lines: [{ accountId: "BIZEXP", amount, dimensions: {} }, { accountId: "BANK", amount: `-${amount}`, dimensions: {} }] }, { principal: SUPER });
    await cell.settle();
    // A finished task with long text everywhere, recorded through the real progress tracker (no model needed).
    tasks = new Orchestrator(cell, async (_task, _signal, progress) => {
      progress({ kind: "start", mode: "finance", stepLimit: 24, deadline: Date.now() + 300_000 });
      progress({ kind: "plan_update", plan: { objective: "Explain how profit moved over the decade across income and expense lines", deliverables: [], doneChecks: [], assumptions: [],
        steps: [{ title: "Read the yearly statements", status: "done" }, { title: "Compare income and expenses", status: "done" }, { title: "Write the explanation", status: "pending" }] } });
      progress({ kind: "tool", tool: "kuber_statement_trend", status: "ok", detail: "profit and loss from FY 2016-17 to FY 2025-26 with year-on-year changes for every line", step: 2 });
      progress({ kind: "check", check: { verdict: "pass", by: "rules+model", findings: [], note: "every figure in the answer matches a ledger balance read during this task" } });
      return { reply: "The books show profit grew from ₹7,16,307.08 in FY 2016-17 to ₹32,26,706.17 in FY 2025-26. ".repeat(8) + "Materials_and_fabrication_consumed_has_stayed_the_largest_expense_line_throughout_without_a_break",
        cards: [], trace: [{ tool: "kuber_statement_trend", ok: true }], engine: "fixture", answeredFrom: [], outcome: "answered", turnId: uuid(), check: { verdict: "pass", by: "rules+model", findings: [] } } as never;
    });
    core = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET }, clock: () => TODAY, orchestrator: tasks });
    const address = await core.listen({ port: 0, host: "127.0.0.1" });
    const port = await freePort();
    origin = `http://localhost:${port}`;
    web = spawn(process.execPath, [BUILD], { env: { PATH: process.env.PATH, CORE_URL: address, CORE_AUTH_SECRET, SESSION_SECRET: SECRET, ORIGIN: origin, HOST: "127.0.0.1", PORT: String(port), NODE_ENV: "production" }, stdio: ["ignore", "pipe", "pipe"] });
    let logs = ""; web.stdout?.on("data", (c) => (logs += c)); web.stderr?.on("data", (c) => (logs += c));
    let ready = false;
    for (let n = 0; n < 150 && !ready; n++) { try { ready = (await fetch(`${origin}/signin`)).ok; } catch { /* starting */ } if (!ready) await new Promise((r) => setTimeout(r, 100)); }
    if (!ready) throw new Error(`web did not start: ${logs.slice(-2000)}`);
    const { chromium } = await import("playwright");
    // Playwright's own Chromium when installed; otherwise the installed Google Chrome (as scripts/verify-accounting-ui.ts).
    browser = await chromium.launch().catch(() => chromium.launch({ channel: "chrome" }));
  }, 180_000);
  afterAll(async () => { tasks?.stop(); await browser?.close(); web?.kill("SIGTERM"); await core?.close(); await stop?.(); });

  it("shows a visitor the public home page, and sends them to sign-in for anything private", async () => {
    const page = await browser!.newPage();
    await page.goto(`${origin}/`);
    expect(new URL(page.url()).pathname).toBe("/");
    expect(await page.locator("body").innerText()).toMatch(/sign in/i);
    await page.goto(`${origin}/record`);
    await page.waitForURL(/signin/);
    expect(await page.locator("body").innerText()).toMatch(/passkey/i);
    await page.close();
  });

  it("enters a balanced voucher and reaches the check step", async () => {
    const page = await as(SUPER);
    await page.goto(`${origin}/record`);
    await page.getByLabel("Narration").fill("Courier charges, synthetic");
    await page.getByLabel("Account, line 1").selectOption("BIZEXP");
    await page.getByLabel("Debit, line 1").fill("1,250");
    await page.getByLabel("Account, line 2").selectOption("BANK");
    await page.getByLabel("Credit, line 2").fill("1,250");
    await page.getByRole("button", { name: /^Check/ }).click();
    // The first step is ticked once the core has checked the voucher (a locator, not a page script: the CSP forbids eval).
    await page.locator("ol.steps").getByText("✓").first().waitFor();
    expect(await page.locator("body").innerText()).toContain("Courier charges, synthetic");
    await page.close();
  });

  it("defines a recurring journal; only someone other than its author prepares the approval", async () => {
    const staff = await as(STAFF);
    await staff.goto(`${origin}/schedules`);
    await staff.getByLabel("Narration").fill("Office rent, synthetic");
    await staff.getByLabel("First month").fill("2026-12-01");
    await staff.getByLabel("Last month").fill("2027-03-31");
    await staff.getByLabel("Debit", { exact: true }).selectOption("BIZEXP");
    await staff.getByLabel("Credit", { exact: true }).selectOption("BANK");
    await staff.getByLabel("Each month (₹)").fill("85,000");
    await staff.getByRole("button", { name: "Set up schedule" }).click();
    await staff.getByText(/someone other than you approves it/i).waitFor();
    await staff.getByRole("button", { name: "Prepare approval for someone else" }).waitFor();
    const ctl = await as(CONTROLLER);
    await ctl.goto(`${origin}/schedules`);
    await ctl.getByRole("button", { name: "Prepare approval", exact: true }).first().click();
    await ctl.locator(".plan").first().waitFor();
    expect(await ctl.locator(".plan").first().innerText()).toMatch(/Office rent, synthetic|schedule/i);
    await staff.close(); await ctl.close();
  });

  it("report runs: prepared, reviewed and issued by three different people, then exported", async () => {
    const staff = await as(STAFF);
    await staff.goto(`${origin}/reports/runs`);
    await staff.locator("#r-from").fill("2026-04-01");
    await staff.locator("#r-to").fill("2027-03-31");
    await staff.getByLabel("Purpose").selectOption("board");
    await staff.getByLabel("Title (optional)").fill("Board pack, synthetic");
    await staff.getByRole("button", { name: "Prepare run" }).click();
    await staff.getByText(/Prepared version 1 at ledger position/).waitFor();
    // The preparer is offered no review or issue.
    expect(await staff.getByRole("button", { name: "Mark reviewed" }).count()).toBe(0);

    const tre = await as(TREASURER);
    await tre.goto(`${origin}/reports/runs`);
    const run = tre.getByRole("region", { name: /Board pack, synthetic version 1/ });
    await run.getByLabel("Review note").fill("Checks pass; ties to the trial balance");
    await run.getByRole("button", { name: "Mark reviewed" }).click();
    await tre.getByText(/Reviewed\. Someone other than the preparer issues it/).waitFor();

    const ctl = await as(CONTROLLER);
    await ctl.goto(`${origin}/reports/runs`);
    const r2 = ctl.getByRole("region", { name: /Board pack, synthetic version 1/ });
    await r2.getByRole("button", { name: "Issue" }).click();
    await ctl.getByText(/Issued\. The run was replayed/).waitFor();
    expect(await ctl.getByRole("region", { name: /Board pack, synthetic version 1/ }).locator(".tag").first().innerText()).toBe("Issued");
    const res = await ctl.request.get(await r2.getByRole("link", { name: "Export CSV" }).getAttribute("href").then((h) => `${origin}${h}`));
    expect(res.status()).toBe(200);
    expect(res.headers()["x-content-sha256"]).toMatch(/^[0-9a-f]{64}$/);
    await staff.close(); await tre.close(); await ctl.close();
  });

  it("financial incidents: recorded by one person, closed by another with a reconciliation reference", async () => {
    const ctl = await as(CONTROLLER);
    await ctl.goto(`${origin}/incidents`);
    await ctl.locator("#n-title").fill("Vendor paid twice, synthetic");
    await ctl.getByLabel("What happened").fill("The same bill went in two payment batches.");
    await ctl.getByLabel("Periods affected").fill("2026-11");
    await ctl.getByLabel("Possible loss (₹)").fill("2,500");
    await ctl.getByLabel("Postings may be duplicated").check();
    await ctl.getByRole("button", { name: "Record incident" }).click();
    await ctl.getByText(/Incident recorded/).waitFor();
    const mine = ctl.getByRole("region", { name: "Vendor paid twice, synthetic" });
    expect(await mine.innerText()).toMatch(/Someone other than you, the owner, closes this incident/);

    const sup = await as(SUPER);
    await sup.goto(`${origin}/incidents`);
    const it2 = sup.getByRole("region", { name: "Vendor paid twice, synthetic" });
    await it2.getByLabel("Reconciliation reference").fill("BANK-REC-2026-11");
    await it2.getByRole("button", { name: "Close incident" }).click();
    await sup.getByRole("status").filter({ hasText: "Closed." }).waitFor();
    await sup.goto(`${origin}/incidents?status=closed`);
    expect(await sup.getByRole("region", { name: "Vendor paid twice, synthetic" }).innerText()).toContain("BANK-REC-2026-11");
    await ctl.close(); await sup.close();
  });

  it("access review: a reviewer records a decision on someone else's item", async () => {
    const sup = await as(SUPER);
    await sup.goto(`${origin}/settings/access-review`);
    await sup.getByRole("heading", { name: "Access review", exact: true }).waitFor();
    const form = sup.locator("form.decide").first();
    if (await form.count()) {
      await form.getByLabel("Note").fill("Role matches the job, synthetic");
      await form.getByRole("button").click();
      await sup.getByText("Decision recorded.").waitFor();
    } else expect(await sup.locator("body").innerText()).toMatch(/Nothing in this period|reviews this item/);
    await sup.close();
  });

  it("group consolidation shows its empty state when no group is defined", async () => {
    const sup = await as(SUPER);
    await sup.goto(`${origin}/reports/group`);
    await sup.getByRole("heading", { name: "Group consolidation", exact: true }).waitFor();
    expect(await sup.locator("body").innerText()).toMatch(/No group is defined/);
    await sup.close();
  });

  it("the new pages fit a phone screen without horizontal scrolling", async () => {
    const sup = await as(SUPER);
    await sup.setViewportSize({ width: 390, height: 844 });
    for (const path of ["/reports/runs", "/incidents", "/settings/access-review", "/reports/group", "/payables", "/sales"]) {
      const res = await sup.goto(`${origin}${path}`);
      expect(res?.status(), path).toBe(200);
      // Evaluated in the page (a string, so this Node-typed file needs no DOM types): null, or the elements that stick out.
      const wide = await sup.evaluate(`document.documentElement.scrollWidth <= innerWidth + 1 ? null
        : [...document.querySelectorAll("main *")].filter((e) => e.getBoundingClientRect().right > innerWidth + 1).slice(0, 3).map((e) => e.tagName.toLowerCase() + "." + e.className).join(", ")`);
      expect(wide, path).toBeNull();
    }
    await sup.close();
  });

  it("the settings pages keep long values inside their cards at every width, with no sideways scrolling", async () => {
    // A long approver name on every "changed by" and approval value: the case that pushed values over each other.
    const send = signedInject(core);
    const put = (kind: string, settings: Record<string, unknown>) => send({ method: "PUT", url: `/v1/tenants/${T}/settings/integrations/${kind}`, tenant: T, principal: LONG,
      payload: { settings, expectedVersion: 0 }, stepUpAt: Date.now() });
    expect((await put("llm", { provider: "anthropic", model: "claude-sonnet-5-5", apiKey: "sk-ant-synthetic-key-0000-1111" })).statusCode).toBe(200);
    await cell.identity.updateAdminSettings(T, LONG, { approveProcessing: { location: "in" } });
    const shots = process.env.KUBER_SHOTS;
    if (shots) mkdirSync(shots, { recursive: true });
    const page = await as(LONG);
    const paths = ["/settings/admin", "/settings", "/settings/members", "/settings/skills", "/settings/licence", "/settings/organisation", "/settings/authority",
      "/settings/tools", "/settings/learning", "/settings/access-review", "/settings/account", "/settings/triggers", "/setup/connections"];
    for (const [width, height] of [[1470, 956], [1280, 800], [1024, 768], [768, 1024], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      for (const path of paths) {
        const res = await page.goto(`${origin}${path}`);
        if (res?.status() !== 200) continue;
        const where = `${path} at ${width}px`;
        const wide = await page.evaluate(`document.documentElement.scrollWidth <= innerWidth + 1 ? null
          : document.documentElement.scrollWidth + "px: " + [...document.querySelectorAll("body *")].filter((e) => e.getBoundingClientRect().right > innerWidth + 1
            && ![...function* () { for (let a = e.parentElement; a; a = a.parentElement) yield a; }()].some((a) => getComputedStyle(a).overflowX !== "visible"))
            .slice(0, 4).map((e) => e.tagName.toLowerCase() + "." + e.className + " " + Math.round(e.getBoundingClientRect().right)).join(", ")`);
        expect(wide, where).toBeNull();
        // Every status value stays inside its own cell, and no two cells overlap.
        const clash = await page.evaluate(`(() => {
          for (const dl of document.querySelectorAll(".sc-facts")) {
            const cells = [...dl.children].map((c) => [c, c.getBoundingClientRect()]);
            for (const [c, r] of cells) for (const k of c.querySelectorAll("*")) { const b = k.getBoundingClientRect(); if (b.width && (b.right > r.right + 1 || b.left < r.left - 1)) return "spills: " + c.textContent.trim().slice(0, 60); }
            for (let i = 0; i < cells.length; i++) for (let j = i + 1; j < cells.length; j++) { const a = cells[i][1], b = cells[j][1];
              if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) return "overlap: " + cells[i][0].textContent.trim().slice(0, 40); }
          }
          // Inside a card nothing reaches past its edge, apart from content in its own scrolling box (a wide table).
          const scrolls = (k, card) => { for (let e = k.parentElement; e && e !== card; e = e.parentElement) if (getComputedStyle(e).overflowX !== "visible") return true; return false; };
          for (const card of document.querySelectorAll("main .panel")) { const r = card.getBoundingClientRect();
            for (const k of card.querySelectorAll("*")) { const b = k.getBoundingClientRect(); if (b.width && b.right > r.right + 1 && !scrolls(k, card)) return "outside card: " + k.tagName.toLowerCase() + "." + k.className; } }
          return null; })()`);
        expect(clash, where).toBeNull();
        if (shots) await page.screenshot({ path: join(shots, `${path.replace(/\//g, "_").slice(1) || "root"}-${width}.png`), fullPage: true });
      }
    }
    await page.close();
  }, 240_000);
  it("the Orchestrator gives a lone task the page's width, keeps its text inside the card and shows no step cap", async () => {
    const task = await tasks.create(T, LONG, B, { requestId: uuid(), goal: "Compare profit over the last ten years and explain the largest swings", mode: "finance", start: true });
    await tasks.start();
    for (let n = 0; n < 100 && (await tasks.get(T, LONG, B, task.id)).status !== "completed"; n++) await new Promise((r) => setTimeout(r, 50));
    expect((await tasks.get(T, LONG, B, task.id)).status).toBe("completed");
    const shots = process.env.KUBER_SHOTS;
    const page = await as(LONG);
    for (const [width, height] of [[1470, 956], [1280, 800], [1024, 768], [768, 1024], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      expect((await page.goto(`${origin}/orchestrator`))?.status()).toBe(200);
      await page.locator("summary", { hasText: "Result and execution evidence" }).click();
      const where = `/orchestrator at ${width}px`;
      const body = await page.locator("main").innerText();
      expect(body, where).toMatch(/Independent check:/);
      expect(body, where).not.toMatch(/Step \d+ of \d+/);
      const wide = await page.evaluate(`document.documentElement.scrollWidth <= innerWidth + 1 ? null : document.documentElement.scrollWidth + "px"`);
      expect(wide, where).toBeNull();
      const fit = await page.evaluate(`(() => {
        const card = document.querySelector(".board .task"), main = document.querySelector("main"), r = card.getBoundingClientRect();
        const scrolls = (k) => { for (let e = k.parentElement; e && e !== card; e = e.parentElement) if (getComputedStyle(e).overflowX !== "visible") return true; return false; };
        for (const k of card.querySelectorAll("*")) { const b = k.getBoundingClientRect(); if (b.width && b.right > r.right + 1 && !scrolls(k)) return "outside card: " + k.tagName.toLowerCase() + "." + k.className; }
        // The only lane with work uses the board's width: the card is at least 90% of it (one column, not one of eight).
        const board = document.querySelector(".board").getBoundingClientRect();
        return r.width >= board.width * 0.9 && board.width >= main.clientWidth * 0.8 ? null : "card " + Math.round(r.width) + " of board " + Math.round(board.width) + " of main " + main.clientWidth; })()`);
      expect(fit, where).toBeNull();
      if (shots) await page.screenshot({ path: join(shots, `orchestrator-${width}.png`), fullPage: true });
    }
    await page.close();
  }, 120_000);
});
