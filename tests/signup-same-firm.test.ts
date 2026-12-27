/**
 * ORG-14: at setup, a person who already has a workspace for the same firm is told so. Only workspaces
 * of their own confirmed address are compared, so nothing is ever said about another customer's firm.
 * A warning only: "Set up anyway" goes ahead.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import postgres from "postgres";
import { buildServer, type Cell } from "@kuber/core";
import { ANY_WORKSPACE, newWorkspaceId } from "@kuber/auth/workspace-id";
import { firmKey } from "@kuber/identity";
import { bookStream } from "@kuber/gl";
import { draftProfile } from "@kuber/contracts/organisation";
import { MemoryMailer } from "../apps/core/src/mailer.ts";
import { settleRecoveryMail } from "../apps/core/src/recovery-routes.ts";
import { CORE_AUTH_SECRET, SoftAuthenticator, signedInject, startCell } from "./helpers.ts";

const mail = new MemoryMailer();
let owner: ReturnType<typeof postgres>;
let cell: Cell, app: FastifyInstance, bare: FastifyInstance, stop: () => Promise<void>;
let send: ReturnType<typeof signedInject>, sendBare: ReturnType<typeof signedInject>;

beforeAll(async () => {
  const started = await startCell({ value: "2026-12-13" });
  ({ cell, stop } = started);
  owner = postgres(started.db.ownerUrl, { max: 2, onnotice: () => undefined });
  app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET }, mailer: mail, publicUrl: "https://kuber.example.com" });
  bare = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET }, mailer: null, publicUrl: "https://kuber.example.com" });
  send = signedInject(app); sendBare = signedInject(bare);
});
afterAll(async () => { await app?.close(); await bare?.close(); await owner?.end(); await stop?.(); });

/** A workspace of `email`, confirmed through its emailed link unless `unconfirmed` (direct sign-up, never confirmed). */
async function workspace(email: string, name: string, firm: string | null, unconfirmed = false) {
  const tenant = newWorkspaceId(name), key = new SoftAuthenticator();
  const s = unconfirmed ? sendBare : send;
  let body: Record<string, string> = { displayName: name, email };
  if (!unconfirmed) {
    const before = mail.outbox.length;
    await s({ method: "POST", url: `/v1/tenants/${ANY_WORKSPACE}/identity/signup/request`, tenant: ANY_WORKSPACE, principal: null, payload: { email, name } });
    await settleRecoveryMail(app);
    body = { signup: /#code=([A-Za-z0-9_-]+)/.exec(mail.outbox[before]!.text)![1]! };
  }
  const options = await s({ method: "POST", url: `/v1/tenants/${tenant}/identity/registration/options`, tenant, principal: null, payload: body });
  const done = await s({ method: "POST", url: `/v1/tenants/${tenant}/identity/registration/verify`, tenant, principal: null, payload: { ...body, response: key.create(options.json()) } });
  expect(done.statusCode, done.body).toBe(201);
  const principal = done.json().principal as string;
  if (firm) {
    const profile = draftProfile("service", "IN", firm);
    await cell.identity.setOrganisation(tenant, principal, profile, 0);
  }
  return { tenant, principal };
}
const ask = async (w: { tenant: string; principal: string }, legalName: string) => {
  const r = await send({ method: "POST", url: `/v1/tenants/${w.tenant}/me/same-firm`, tenant: w.tenant, principal: w.principal, payload: { legalName } });
  expect(r.statusCode, r.body).toBe(200);
  return r.json().legalName as string | null;
};

describe("the firm's name as compared", () => {
  it("ignores case, punctuation, spacing and the short forms", () => {
    const same = firmKey("Gigkri Technology Private Limited");
    for (const n of ["gigkri  technology private limited", "GIGKRI TECHNOLOGY PVT LTD", "Gigkri Technology Pvt. Ltd.", " Gigkri-Technology Pvt.Ltd "]) expect(firmKey(n), n).toBe(same);
    expect(firmKey("A.B.C. Traders L.L.P.")).toBe(firmKey("ABC Traders LLP"));
    expect(firmKey("Gigkri Technologies Private Limited")).not.toBe(same);
    expect(firmKey("गिगक्री टेक")).not.toBe(firmKey("गिगक्री टक"));
    expect(firmKey("---")).toBe("");
  });
});

describe("same firm at setup", () => {
  it("says so for the same confirmed address, spelling aside", async () => {
    await workspace("same@example.com", "First", "Gigkri Technology Private Limited");
    const second = await workspace("same@example.com", "Second", null);
    expect(await ask(second, "gigkri technology pvt. ltd")).toBe("Gigkri Technology Private Limited");
    expect(await ask(second, "Another Firm Private Limited")).toBeNull();
  });

  it("says nothing about another person's firm of the same name, nor about one's own workspace", async () => {
    const theirs = await workspace("theirs@example.com", "Theirs", "Shared Name Traders");
    const mine = await workspace("mine@example.com", "Mine", null);
    expect(await ask(mine, "Shared Name Traders")).toBeNull();
    expect(await ask(theirs, "Shared Name Traders")).toBeNull();
  });

  it("says nothing unless the address is confirmed on both sides", async () => {
    await workspace("half@example.com", "Confirmed", "Half Confirmed Works");
    const unconfirmed = await workspace("half@example.com", "Unconfirmed", "Claimed Only Works", true);
    expect(await ask(unconfirmed, "Half Confirmed Works")).toBeNull();
    const confirmed = await workspace("half@example.com", "Again", null);
    expect(await ask(confirmed, "Claimed Only Works")).toBeNull();
    expect(await ask(confirmed, "Half Confirmed Works")).toBe("Half Confirmed Works");
  });
});

// ---------------------------------------------------------------- through the web app
const BUILD = join(import.meta.dirname, "..", "apps/web/build/index.js");
describe.skipIf(!existsSync(BUILD))("the setup page", () => {
  let web: ChildProcess, origin = "";
  beforeAll(async () => {
    const core = await app.listen({ port: 0, host: "127.0.0.1" });
    const s = createServer(); await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const port = (s.address() as { port: number }).port; await new Promise<void>((r) => s.close(() => r()));
    origin = `http://localhost:${port}`;
    web = spawn(process.execPath, [BUILD], { env: { PATH: process.env.PATH, CORE_URL: core, CORE_AUTH_SECRET, SESSION_SECRET: randomBytes(32).toString("hex"), ORIGIN: origin, HOST: "127.0.0.1", PORT: String(port), NODE_ENV: "production", ADDRESS_HEADER: "X-Forwarded-For", XFF_DEPTH: "1" } });
    for (let n = 0; n < 150; n++) { try { if ((await fetch(`${origin}/signin`, { headers: { "x-forwarded-for": "10.0.0.1" } })).ok) return; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
    throw new Error("web did not start");
  }, 60_000);
  afterAll(() => { web?.kill("SIGTERM"); });

  /** A new workspace signed up through the web, and its setup form as that session posts it. */
  let people = 0;
  async function signedUp(email: string) {
    const from = { "x-forwarded-for": `10.1.0.${++people}` };
    const to = (path: string, body: unknown, cookie = "") => fetch(`${origin}${path}`, { method: "POST", headers: { ...from, "content-type": "application/json", origin, cookie }, body: JSON.stringify(body) });
    const before = mail.outbox.length;
    await to("/signin/signup/request", { name: "Asha", email });
    await settleRecoveryMail(app);
    const signup = /#code=([A-Za-z0-9_-]+)/.exec(mail.outbox[before]!.text)![1]!;
    const key = new SoftAuthenticator();
    const o = await to("/signin/passkey/options", { mode: "register", signup });
    const v = await to("/signin/passkey/verify", { response: key.create(((await o.json()) as { options: never }).options) }, o.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "));
    expect(v.status, await v.clone().text()).toBe(200);
    const sessionOf = (r: Response) => r.headers.getSetCookie().map((c) => c.split(";")[0]!).filter((c) => c.startsWith("kuber_session=")).join("; ");
    const session = sessionOf(v);
    // The cookie is encrypted: the newest member in the database is this sign-up.
    const [made] = await owner`SELECT tenant_id, principal FROM identity.members ORDER BY created_at DESC LIMIT 1`;
    const tenant = made!.tenant_id as string, principal = made!.principal as string;
    const submit = (fields: Record<string, string>, cookie = session) => fetch(`${origin}/setup`, { method: "POST", redirect: "manual",
      headers: { ...from, origin, cookie, accept: "text/html", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields) });
    const signInAgain = async () => {
      await cell.settle();   // the list of books is a read model
      const again = await to("/signin/passkey/options", { mode: "signin", workspace: tenant });
      const done = await to("/signin/passkey/verify", { response: key.get(((await again.json()) as { options: never }).options) }, again.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "));
      expect(done.status, await done.clone().text()).toBe(200);
      return sessionOf(done);
    };
    return { tenant, principal, submit, signInAgain };
  }
  const get = (path: string, cookie: string) => fetch(`${origin}${path}`, { redirect: "manual", headers: { "x-forwarded-for": "10.3.0.1", cookie, accept: "text/html" } });

  // The whole setup action for both personal types: bank registration and the three opening balances.
  // `halfDone` is a setup that stopped after opening the book; posting the form again finishes it.
  it.each([["individual", false], ["household", false], ["individual", true]] as const)("finishes setup for '%s' (half done before: %s), and again without harm", async (type, halfDone) => {
    const w = await signedUp(`${type}-${halfDone ? "half" : "new"}@example.com`);
    if (halfDone) await cell.gl.openBook(w.tenant, "main", w.tenant, type, w.principal);
    const form = { type, country: "IN", legalName: `Asha ${type}`, address: "1 Road", city: "Chennai", state: "Tamil Nadu", fiscalYearStartMonth: "4",
      bank: "1000", bankName: "State Bank of India", accountNumber: "123456789012", ifsc: "SBIN0001234", cash: "500", loans: "200" };
    const events = async (kind: string) => (await cell.store.readStream(w.tenant, bookStream(w.tenant, "main"))).filter((e) => e.type === kind);
    for (const pass of ["first", "again"]) {
      const res = await w.submit(form);
      expect(res.status, `${pass}: ${await res.clone().text()}`).toBe(303);
      expect(await events("BookEntityTypeSet"), pass).toHaveLength(0);
      expect((await events("JournalPosted")).length, pass).toBe(3);
    }
  });

  it("picks up a half-finished setup after signing in again, until the first entry", async () => {
    const w = await signedUp("resume@example.com");
    await cell.gl.openBook(w.tenant, "main", w.tenant, "individual", w.principal);
    await cell.identity.setOrganisation(w.tenant, w.principal, draftProfile("individual", "IN", "Asha Resume"), 0);
    const cookie = await w.signInAgain();

    const home = await (await get("/", cookie)).text();
    expect(home).toContain("Add your opening balances");
    const page = await get("/setup", cookie);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Finish setting up.");
    expect(html).toContain("Asha Resume");
    expect(html).not.toContain("Who are these books for?");

    const balances = { bank: "1000", bankName: "State Bank of India", accountNumber: "123456789012", ifsc: "SBIN0001234", cash: "500", loans: "200" };
    const events = async (kind: string) => (await cell.store.readStream(w.tenant, bookStream(w.tenant, "main"))).filter((e) => e.type === kind);
    for (const pass of ["first", "again"]) {
      const res = await w.submit(balances, cookie);
      expect(res.status, `${pass}: ${await res.clone().text()}`).toBe(303);
      expect((await events("JournalPosted")).length, pass).toBe(3);
    }
    await cell.settle();
    // The saved organisation was left as it was.
    const [org] = await owner`SELECT version FROM identity.organisation WHERE tenant_id = ${w.tenant}`;
    expect(Number(org!.version)).toBe(1);
    // Balances are in: no more prompt, but /setup stays open until the first entry.
    expect(await (await get("/", cookie)).text()).not.toContain("Add your opening balances");
    expect((await get("/setup", cookie)).status).toBe(200);

    await cell.gl.execute(w.tenant, "main", { kind: "PostJournal", journalId: "first-entry", txnDate: "2026-12-13", narration: "Groceries", voucherType: "journal", autonomy: "human", entry: "manual",
      lines: [{ accountId: "CASH", amount: "-100", dimensions: {} }, { accountId: "BANK", amount: "100", dimensions: {} }] }, { principal: w.principal });
    await cell.settle();
    const closed = await get("/setup", cookie);
    expect([closed.status, closed.headers.get("location")]).toEqual([303, "/"]);
    // A form sent late is refused (the page load then sends it home) and posts nothing.
    const late = await w.submit({ ...balances, cash: "900" }, cookie);
    expect([late.status, late.headers.get("location")]).toEqual([303, "/"]);
    await cell.settle();
    expect(await events("JournalPosted")).toHaveLength(4);
  });

  it("shows the whole form again when the organisation was never saved", async () => {
    const w = await signedUp("unsaved@example.com");
    await cell.gl.openBook(w.tenant, "main", w.tenant, "household", w.principal);
    const cookie = await w.signInAgain();
    const html = await (await get("/setup", cookie)).text();
    expect(html).toContain("Who are these books for?");
    const res = await w.submit({ type: "household", country: "IN", legalName: "Rao home", address: "1 Road", city: "Chennai", state: "Tamil Nadu", fiscalYearStartMonth: "4" }, cookie);
    expect(res.status, await res.clone().text()).toBe(303);
  });

  it("warns once, and 'Set up anyway' opens the books", async () => {
    await workspace("page@example.com", "Page", "Page Firm Private Limited");
    const to = (path: string, body: unknown, cookie = "") => fetch(`${origin}${path}`, { method: "POST", headers: { "x-forwarded-for": "10.2.0.1", "content-type": "application/json", origin, cookie }, body: JSON.stringify(body) });
    await to("/signin/signup/request", { name: "Page", email: "page@example.com" });
    await settleRecoveryMail(app);
    const signup = /#code=([A-Za-z0-9_-]+)/.exec(mail.outbox.at(-1)!.text)![1]!;
    const o = await to("/signin/passkey/options", { mode: "register", signup });
    const v = await to("/signin/passkey/verify", { response: new SoftAuthenticator().create(((await o.json()) as { options: never }).options) }, o.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "));
    expect(v.status, await v.clone().text()).toBe(200);
    const session = v.headers.getSetCookie().map((c) => c.split(";")[0]!).filter((c) => c.startsWith("kuber_session=")).join("; ");
    const submit = (extra: Record<string, string>) => fetch(`${origin}/setup`, { method: "POST", redirect: "manual",
      headers: { "x-forwarded-for": "10.2.0.1", origin, cookie: session, accept: "text/html", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ type: "company", country: "IN", orgType: "service", legalName: "page firm pvt ltd", legalForm: "private_limited",
        address: "1 Road", city: "Chennai", state: "Tamil Nadu", fiscalYearStartMonth: "4", ...extra }) });
    const warned = await submit({});
    expect(warned.status).toBe(409);
    expect(await warned.text()).toContain("Page Firm Private Limited");
    const anyway = await submit({ anyway: "yes" });
    expect(anyway.status, await anyway.clone().text()).toBe(303);
  });
});
