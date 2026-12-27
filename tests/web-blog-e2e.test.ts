import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { createCipheriv, hkdfSync, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Browser, BrowserContext, Page } from "playwright";
import { buildServer, type Cell } from "@kuber/core";
import { CORE_AUTH_SECRET, enrol, startCell } from "./helpers.ts";

const BUILD = join(import.meta.dirname, "../apps/web/build/index.js");
const enabled = process.env.KUBER_E2E === "1" && existsSync(BUILD);
const T = "blog-e2e", SYS = "blog-system", STAFF = "staff:rita", ADMIN = "admin:jay", OWNER = "system_owner:asha";
const SECRET = randomBytes(32).toString("hex");
let cell: Cell, stop: () => Promise<void>, core: ReturnType<typeof buildServer>, web: ChildProcess | undefined, browser: Browser | undefined, origin = "";
const contexts = new Map<string, BrowserContext>();

/** The web app's encrypted session cookie for `principal` (the format apps/web/src/lib/server/session.ts reads). */
function cookieFor(principal: string) {
  const value = { tenant: principal === OWNER ? SYS : T, principal, role: principal.split(":")[0], books: null, name: principal, book: null, sid: randomBytes(24).toString("base64url"), issuedAt: Date.now() };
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


describe.skipIf(!enabled)("public blog and Superbook review", () => {
  beforeAll(async () => {
    ({cell, stop} = await startCell({value:"2026-12-13"}, {instanceOperators:[{tenant:SYS,principal:OWNER}]}));
    await enrol(cell, T, [ADMIN, STAFF, "staff:lee"]);
    await enrol(cell, SYS, [OWNER]);
    core = buildServer(cell, {auth:{secret:CORE_AUTH_SECRET}});
    const address = await core.listen({ port: 0, host: "127.0.0.1" });
    const port = await freePort();
    origin = `http://localhost:${port}`;
    web = spawn(process.execPath, [BUILD], { env: { PATH: process.env.PATH, CORE_URL: address, CORE_AUTH_SECRET, SESSION_SECRET: SECRET, ORIGIN: origin, BODY_SIZE_LIMIT: "8M", HOST: "127.0.0.1", PORT: String(port), NODE_ENV: "production" }, stdio: ["ignore", "pipe", "pipe"] });
    let logs = ""; web.stdout?.on("data", (c) => (logs += c)); web.stderr?.on("data", (c) => (logs += c));
    let ready = false;
    for (let n = 0; n < 150 && !ready; n++) { try { ready = (await fetch(`${origin}/signin`)).ok; } catch { /* starting */ } if (!ready) await new Promise((r) => setTimeout(r, 100)); }
    if (!ready) throw new Error(`web did not start: ${logs.slice(-2000)}`);
    const { chromium } = await import("playwright");
    // Playwright's own Chromium when installed; otherwise the installed Google Chrome (as scripts/verify-accounting-ui.ts).
    browser = await chromium.launch().catch(() => chromium.launch({ channel: "chrome" }));
  }, 180_000);
  afterAll(async () => { await browser?.close(); web?.kill("SIGTERM"); await core?.close(); await stop?.(); });

  it("renders approved posts and social metadata for signed-out visitors, with a moderated discussion", async () => {
    const admin = await as(ADMIN), writer = await as(STAFF), moderator = await as(OWNER);
    const visitor = await browser!.newPage({viewport:{width:375,height:812},javaScriptEnabled:false});
    const title = "How to reconcile a bank statement";
    await admin.goto(origin + "/blog/studio?view=authors");
    await admin.locator("form").filter({hasText:STAFF}).getByText("Allow posts").click();
    await admin.getByText("Revoke access").waitFor();
    await writer.goto(origin + "/blog/studio?view=write");
    await writer.getByLabel("Title", {exact:true}).fill(title);
    await writer.locator("textarea[name=summary]").fill("A guide to checking your bank balance.");
    await writer.locator("textarea[name=body]").fill("Check your opening balance.\n\nCompare each entry. </script><script>invalid()</script>");
    await writer.waitForFunction("document.querySelector('input[name=banner]')?.value.length > 500");
    const generated = await writer.locator("input[name=banner]").inputValue();
    await writer.locator("input[type=file]").setInputFiles(join(import.meta.dirname, "../apps/web/static/og-q-kuber.png"));
    await writer.getByLabel("Image description").fill("Q-Kuber logo on a dark background");
    expect(await writer.locator("input[name=banner]").inputValue()).not.toBe(generated);
    await writer.getByText("Submit for review").click();
    await writer.getByText("Article · pending").waitFor();
    await visitor.goto(origin + "/blog");
    expect(await visitor.content()).not.toContain(title);
    await moderator.goto(origin + "/blog/studio?view=review");
    await moderator.getByText("Approve and publish").click();
    await moderator.getByText("Published to the public blog.").waitFor();
    await visitor.goto(origin + "/");
    await visitor.getByText(title).click();
    await visitor.locator("article h1").waitFor();
    const article = visitor.url();
    expect(article).toContain("/blog/how-to-reconcile-a-bank-statement-");
    expect(await visitor.locator('link[rel=canonical]').getAttribute("href")).toBe(article);
    expect(await visitor.locator('meta[property="og:title"]').getAttribute("content")).toBe(title);
    const image = await visitor.locator('meta[property="og:image"]').getAttribute("content");
    expect(image).toMatch(/banner.jpg$/);
    expect(await visitor.locator('meta[name="twitter:image"]').getAttribute("content")).toBe(image);
    const photo = await fetch(image!);
    expect(photo.headers.get("content-type")).toContain("image/jpeg");
    expect((await photo.arrayBuffer()).byteLength).toBeGreaterThan(500);
    const schema = JSON.parse((await visitor.locator('script[type="application/ld+json"]').textContent())!);
    expect(schema.headline).toBe(title);
    expect(schema.description).toBe("A guide to checking your bank balance.");
    expect(await visitor.locator("article img").getAttribute("alt")).toBe("Q-Kuber logo on a dark background");
    expect(await visitor.locator("article img").evaluate(img => (img as unknown as {naturalWidth: number}).naturalWidth)).toBe(1200);
    expect(await visitor.locator("article img").evaluate(img => (img as unknown as {naturalHeight: number}).naturalHeight)).toBe(630);
    expect(await visitor.content()).not.toContain("<script>invalid()");
    expect(await visitor.evaluate("document.documentElement.scrollWidth")).toBeLessThanOrEqual(375);
    expect(await (await fetch(origin + "/blog-sitemap.xml")).text()).toContain(article);
    const commenter = await as("staff:lee");
    await commenter.goto(article);
    await commenter.locator("textarea").fill("This was helpful.");
    await commenter.getByText("Submit for review").click();
    await commenter.getByText(/Comment sent for review/).waitFor();
    await visitor.reload();
    expect(await visitor.content()).not.toContain("This was helpful.");
    await moderator.reload();
    await moderator.getByText("Approve and publish").click();
    await moderator.getByText("Published to the public blog.").waitFor();
    await visitor.reload();
    await visitor.getByText("This was helpful.").waitFor();
    await moderator.goto(article);
    await moderator.getByLabel("Homepage position").selectOption("1");
    await moderator.getByText("Save position").click();
    await moderator.getByText("Featured on the homepage.").waitFor();
    await moderator.getByText("Remove article").click();
    await moderator.getByText("Confirm removal").first().click();
    await moderator.waitForURL(origin + "/blog");
    expect((await fetch(article)).status).toBe(404);
    expect((await fetch(image!)).status).toBe(404);
    expect(await (await fetch(origin + "/blog-sitemap.xml")).text()).not.toContain(article);
  }, 60000);
});
