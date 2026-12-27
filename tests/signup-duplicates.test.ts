/**
 * ORG-14 email first: one address must not silently get a second workspace.
 *   - with platform mail, self sign-up starts with an emailed link; the page answers the same way for every address
 *   - an address already used (confirmed or not) is told so by mail, and may still ask for another workspace
 *   - a link works once, for 30 minutes; without platform mail sign-up is direct, as before
 *   - the cross-workspace directory holds keyed hashes only and follows changes, removal and crypto-shred
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import postgres from "postgres";
import type { FastifyInstance } from "fastify";
import { buildServer, type Cell } from "@kuber/core";
import { ANY_WORKSPACE, newWorkspaceId, workspaceOfPasskey } from "@kuber/auth/workspace-id";
import { EMAIL_DIRECTORY_BACKFILL, SIGNUP_SCOPE, backfillEmailDirectory, emailVerificationCtx, memberEmailCtx } from "@kuber/identity";
import { MemoryMailer } from "../apps/core/src/mailer.ts";
import { settleRecoveryMail } from "../apps/core/src/recovery-routes.ts";
import { Keyring } from "@kuber/crypto";
import { EventStore } from "@kuber/eventstore";
import { KeyAdmin } from "../apps/core/src/keys-admin.ts";
import { CORE_AUTH_SECRET, SoftAuthenticator, signedInject, startCell } from "./helpers.ts";

const mail = new MemoryMailer();
let cell: Cell, app: FastifyInstance, bare: FastifyInstance, stop: () => Promise<void>;
let owner: ReturnType<typeof postgres>;
let send: ReturnType<typeof signedInject>, sendBare: ReturnType<typeof signedInject>;

const post = (s: typeof send, tenant: string, path: string, payload: unknown = {}, principal: string | null = null) =>
  s({ method: "POST", url: `/v1/tenants/${tenant}/identity/${path}`, tenant, principal, payload });
const signup = (path: string, payload: unknown = {}) => post(send, ANY_WORKSPACE, `signup/${path}`, payload);

/** Ask for a link; answer the reply and the mail it produced, if any. */
async function ask(email: string, name = "Laksh") {
  const before = mail.outbox.length;
  const reply = await signup("request", { email, name });
  await settleRecoveryMail(app);
  const sent = mail.outbox.slice(before);
  expect(sent.length).toBeLessThanOrEqual(1);
  const m = sent[0];
  return { reply, mail: m, code: m ? /\/signin\/create#code=([A-Za-z0-9_-]+)/.exec(m.text)?.[1] : undefined, known: m?.subject === "You already have a Q-Kuber workspace" };
}
/** Is the address known? Asked through the front door, with the per-address mail limit kept out of the way. */
async function known(email: string) {
  const hash = (await cell.identity.signups.hasher())(email);
  const rows = await owner`SELECT 1 FROM identity.email_directory d JOIN identity.members m USING (tenant_id, principal)
    WHERE d.email_hash = ${hash} AND m.status = 'active'`;
  return rows.length > 0;
}
/** Open a link: create the passkey and the workspace it stands for. */
async function open(code: string, key = new SoftAuthenticator()) {
  const who = await signup("inspect", { code });
  if (who.statusCode !== 200) return { tenant: "", key, done: who };
  const tenant = newWorkspaceId(who.json().name);
  const options = await post(send, tenant, "registration/options", { signup: code });
  if (options.statusCode !== 200) return { tenant, key, done: options };
  return { tenant, key, done: await post(send, tenant, "registration/verify", { signup: code, response: key.create(options.json()) }) };
}
/** The direct sign-up of a server without platform mail. */
async function direct(displayName: string, email?: string) {
  const tenant = newWorkspaceId(displayName), key = new SoftAuthenticator();
  const options = await post(sendBare, tenant, "registration/options", { displayName, ...(email ? { email } : {}) });
  expect(options.statusCode, options.body).toBe(200);
  const done = await post(sendBare, tenant, "registration/verify", { displayName, ...(email ? { email } : {}), response: key.create(options.json()) });
  expect(done.statusCode, done.body).toBe(201);
  await settleRecoveryMail(app);   // both servers of this file hear the cell's sign-up hook: let app's confirmation go out
  return { tenant, key, principal: done.json().principal as string };
}
async function create(email: string, name: string) {
  const a = await ask(email, name);
  const r = await open(a.code!);
  expect(r.done.statusCode, r.done.body).toBe(201);
  return { ...r, principal: r.done.json().principal as string };
}

beforeAll(async () => {
  const started = await startCell({ value: "2026-12-13" });
  ({ cell, stop } = started);
  owner = postgres(started.db.ownerUrl, { max: 2, onnotice: () => undefined });
  app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET }, mailer: mail, publicUrl: "https://kuber.example.com" });
  bare = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET }, mailer: null, publicUrl: "https://kuber.example.com" });
  send = signedInject(app); sendBare = signedInject(bare);
});
afterAll(async () => { await app?.close(); await bare?.close(); await owner?.end(); await stop?.(); });

describe("email first sign-up", () => {
  it("a new address gets a link; opening it makes the workspace with that address confirmed", async () => {
    expect((await signup("mode")).json()).toEqual({ emailFirst: true });
    const a = await ask("  New.Person@Example.com ", "New Person");
    expect(a.reply.statusCode).toBe(202);
    expect(a.mail).toMatchObject({ to: "new.person@example.com", subject: "Create your Q-Kuber workspace" });
    expect((await signup("inspect", { code: a.code })).json()).toEqual({ name: "New Person", email: "new.person@example.com" });
    const r = await open(a.code!);
    expect(r.done.statusCode, r.done.body).toBe(201);
    expect(r.done.json()).toMatchObject({ principal: "superuser:new-person", displayName: "New Person" });
    const status = await cell.identity.emailRecovery.status(r.tenant, "superuser:new-person");
    expect(status).toMatchObject({ email: "new.person@example.com", pending: null });
    expect(await known("new.person@example.com")).toBe(true);
  });

  it("a known address is told by mail only; the page answer is identical and nothing is created", async () => {
    await create("known@example.com", "Known");
    const count = async () => (await owner`SELECT count(*)::int AS n FROM identity.members`)[0]!.n;
    const members = await count();
    const fresh = await ask("never-seen@example.com"), again = await ask("known@example.com");
    expect(again.reply.statusCode).toBe(fresh.reply.statusCode);
    expect(again.reply.body).toBe(fresh.reply.body);
    expect(again.known).toBe(true);
    expect(again.mail!.text).toContain("https://kuber.example.com/signin\n");
    expect(again.mail!.text).toContain("Create another workspace");
    expect(await count()).toBe(members);
  });

  it("Create another workspace: someone who has one may still make a second", async () => {
    const first = await create("two-firms@example.com", "Two");
    const second = await create("two-firms@example.com", "Two");
    expect(second.tenant).not.toBe(first.tenant);
    expect((await ask("two-firms@example.com")).known).toBe(true);
  });

  it("a link works once, and for 30 minutes", async () => {
    const used = await ask("once@example.com", "Once");
    expect((await open(used.code!)).done.statusCode).toBe(201);
    const again = await open(used.code!);
    expect([again.done.statusCode, again.done.json().error]).toEqual([403, "bad_code"]);
    const tenant = newWorkspaceId("Replay");
    expect((await post(send, tenant, "registration/options", { signup: used.code })).statusCode).toBe(403);

    const late = await ask("late@example.com", "Late");
    const [row] = await owner`SELECT extract(epoch FROM expires_at - created_at) AS life FROM identity.signup_requests WHERE used_at IS NULL ORDER BY created_at DESC LIMIT 1`;
    expect(Math.round(Number(row!.life) / 60)).toBe(30);
    await owner`UPDATE identity.signup_requests SET expires_at = now() - interval '1 second' WHERE used_at IS NULL`;
    expect((await signup("inspect", { code: late.code })).statusCode).toBe(403);
    expect((await post(send, newWorkspaceId("Late"), "registration/options", { signup: late.code })).statusCode).toBe(403);
    await cell.identity.signups.purgeExpired();
    expect(await owner`SELECT 1 FROM identity.signup_requests WHERE tenant_id = ${SIGNUP_SCOPE} AND (used_at IS NOT NULL OR expires_at <= now())`).toHaveLength(0);
  });

  it("two people racing on one link make one workspace", async () => {
    const a = await ask("race@example.com", "Race");
    const results = await Promise.all([open(a.code!), open(a.code!)]);
    expect(results.filter((r) => r.done.statusCode === 201)).toHaveLength(1);
    const made = await owner`SELECT 1 FROM identity.email_directory WHERE email_hash = ${(await cell.identity.signups.hasher())("race@example.com")}`;
    expect(made).toHaveLength(1);
  });

  it("an address gets three emails in a quarter of an hour, then the same reply and no mail", async () => {
    const replies = [];
    for (let i = 0; i < 4; i++) replies.push(await ask("flood@example.com"));
    expect(replies.map((r) => !!r.mail)).toEqual([true, true, true, false]);
    expect(replies[3]!.reply.body).toBe(replies[0]!.reply.body);
  });

  it("with platform mail a new workspace is made only from the link; invitations are unchanged", async () => {
    const tenant = newWorkspaceId("Direct");
    for (const path of ["registration/options", "registration/verify"]) {
      const r = await post(send, tenant, path, { displayName: "Direct", email: "direct@example.com", response: {} });
      expect([r.statusCode, r.json().error], path).toEqual([403, "signup_by_email"]);
    }
    const team = await create("team@example.com", "Team");
    const inv = await cell.identity.invite(team.tenant, team.principal, { role: "staff", displayName: "Dev" });
    const options = await post(send, team.tenant, "registration/options", { enrolment: inv.token });
    expect(options.statusCode, options.body).toBe(200);
    expect((await post(send, team.tenant, "registration/verify", { enrolment: inv.token, response: new SoftAuthenticator().create(options.json()) })).statusCode).toBe(201);
    const link = await ask("mixed@example.com", "Mixed");
    expect((await post(send, team.tenant, "registration/options", { signup: link.code, enrolment: inv.token })).statusCode).toBe(403);
    expect((await post(send, team.tenant, "registration/options", { signup: link.code })).statusCode).toBe(409);
    expect((await open(link.code!)).done.statusCode).toBe(201);              // the refused tries did not use the link up
  });

  it("no platform mail: no link is offered and sign-up is direct", async () => {
    expect((await post(sendBare, ANY_WORKSPACE, "signup/mode")).json()).toEqual({ emailFirst: false });
    const r = await post(sendBare, ANY_WORKSPACE, "signup/request", { email: "bare@example.com", name: "Bare" });
    expect([r.statusCode, r.json().error]).toEqual([409, "signup_direct"]);
    await direct("Bare", "bare@example.com");
    // Its address, though never confirmed, is known once mail is there.
    expect((await ask("bare@example.com")).known).toBe(true);
    await direct("No Address");
  });

  it("neither events nor logs carry an address", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a) => { lines.push(a.join(" ")); });
    const broken = vi.spyOn(mail, "send").mockRejectedValueOnce(new Error("550 <secret.person@example.com>: recipient rejected"));
    try {
      await signup("request", { email: "secret.person@example.com", name: "Secret" });
      await settleRecoveryMail(app);
    } finally { spy.mockRestore(); broken.mockRestore(); }
    expect(lines.join("\n")).toContain("[address]");
    expect(lines.join("\n")).not.toContain("secret.person");
    const made = await create("quiet@example.com", "Quiet");
    const events = await cell.store.readEvents({ tenantId: made.tenant });
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain("quiet@example.com");
    const [row] = await owner`SELECT email_hash FROM identity.email_directory WHERE tenant_id = ${made.tenant} AND kind = 'recovery'`;
    expect(row!.email_hash).not.toContain("quiet");
  });
});

describe("the directory follows the address", () => {
  const change = async (tenant: string, principal: string, to: string) => {
    const c = await cell.identity.emailRecovery.requestChange(tenant, principal, to, { stepUpAt: Date.now() });
    await cell.identity.emailRecovery.confirm(tenant, c.token);
  };

  it("after a change, only the new address is known; after removal, neither", async () => {
    const m = await create("before@example.com", "Mover");
    await change(m.tenant, m.principal, "after@example.com");
    expect([await known("before@example.com"), await known("after@example.com")]).toEqual([false, true]);
    await cell.identity.emailRecovery.remove(m.tenant, m.principal, { stepUpAt: Date.now() });
    expect(await known("after@example.com")).toBe(false);
  });

  it("a requested but unconfirmed change is known too, and an operator's setting replaces it", async () => {
    const m = await create("held@example.com", "Holder");
    await cell.identity.emailRecovery.requestChange(m.tenant, m.principal, "wanted@example.com", { stepUpAt: Date.now() });
    expect([await known("held@example.com"), await known("wanted@example.com")]).toEqual([true, true]);
    await cell.identity.emailRecovery.operatorSet(m.tenant, "system:operator", m.principal, "operator@example.com");
    expect([await known("held@example.com"), await known("operator@example.com")]).toEqual([false, true]);
  });

  it("a role change keeps the address known", async () => {
    const m = await create("role@example.com", "Role");
    const second = await cell.identity.invite(m.tenant, m.principal, { role: "superuser", displayName: "Other" });
    const options = await post(send, m.tenant, "registration/options", { enrolment: second.token });
    await post(send, m.tenant, "registration/verify", { enrolment: second.token, response: new SoftAuthenticator().create(options.json()) });
    const moved = await cell.identity.changeMember(m.tenant, second.principal, m.principal, { role: "controller" });
    expect(moved.principal).toBe("controller:role");
    expect(await known("role@example.com")).toBe(true);
    await cell.identity.revoke(m.tenant, second.principal, moved.principal);
    expect(await known("role@example.com")).toBe(false);
  });

  it("crypto-shredding a workspace removes its rows, and the address counts as new", async () => {
    const m = await create("gone@example.com", "Gone");
    expect((await ask("gone@example.com")).known).toBe(true);
    // Shredding is an operator's act, on the owner connection.
    const keyring = new Keyring(owner, cell.keyring.kms);
    const admin = new KeyAdmin(owner, keyring, new EventStore(owner, "admin", { keyring }), 0);
    await admin.shred(m.tenant, "operator:test", "erasure request");
    expect(await owner`SELECT 1 FROM identity.email_directory WHERE tenant_id = ${m.tenant}`).toHaveLength(0);
    expect((await ask("gone@example.com")).known).toBe(false);
    const report = await admin.erasureReport();
    expect(report.unclassified).toEqual([]);
    expect(report.residue[m.tenant]).toBeUndefined();
  });

  it("is filled once for the addresses workspaces already hold", async () => {
    const confirmed = await create("old-confirmed@example.com", "Old");
    await direct("Older", "old-pending@example.com");
    await owner`DELETE FROM identity.email_directory`;
    await owner`DELETE FROM public.schema_migrations WHERE id = ${EMAIL_DIRECTORY_BACKFILL}`;
    expect(await known("old-confirmed@example.com")).toBe(false);
    const ctx = { member: memberEmailCtx, verification: emailVerificationCtx };
    expect(await backfillEmailDirectory(owner, cell.keyring, ctx)).toBeGreaterThanOrEqual(2);
    expect([await known("old-confirmed@example.com"), await known("old-pending@example.com")]).toEqual([true, true]);
    expect(await backfillEmailDirectory(owner, cell.keyring, ctx)).toBe(0);
    expect(confirmed.tenant).toBeTruthy();
  });
});

// ---------------------------------------------------------------- through the web app
const BUILD = join(import.meta.dirname, "..", "apps/web/build/index.js");
describe.skipIf(!existsSync(BUILD))("email first sign-up through the web app", () => {
  let web: ChildProcess, origin = "";
  beforeAll(async () => {
    const core = await app.listen({ port: 0, host: "127.0.0.1" });
    const s = createServer(); await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const port = (s.address() as { port: number }).port; await new Promise<void>((r) => s.close(() => r()));
    origin = `http://localhost:${port}`;
    web = spawn(process.execPath, [BUILD], { env: { PATH: process.env.PATH, CORE_URL: core, CORE_AUTH_SECRET, SESSION_SECRET: randomBytes(32).toString("hex"), ORIGIN: origin, HOST: "127.0.0.1", PORT: String(port), NODE_ENV: "production" } });
    for (let n = 0; n < 150; n++) { try { if ((await fetch(`${origin}/signin`)).ok) return; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
    throw new Error("web did not start");
  }, 60_000);
  afterAll(() => { web?.kill("SIGTERM"); });

  const to = (path: string, body: unknown, cookie = "") => fetch(`${origin}${path}`, { method: "POST", headers: { "content-type": "application/json", origin, cookie }, body: JSON.stringify(body) });

  it("asks for a link, opens it and lands on setup with a passkey that signs in", async () => {
    const asked = await to("/signin/signup/request", { name: "Web Person", email: "web@example.com" });
    expect(asked.status, await asked.clone().text()).toBe(202);
    await settleRecoveryMail(app);
    const code = /#code=([A-Za-z0-9_-]+)/.exec(mail.outbox.at(-1)!.text)![1]!;
    expect((await (await to("/signin/signup/inspect", { code })).json())).toEqual({ name: "Web Person", email: "web@example.com" });
    expect((await to("/signin/passkey/options", { mode: "register", name: "Web Person", email: "web@example.com" })).status).toBe(403);
    const o = await to("/signin/passkey/options", { mode: "register", signup: code });
    expect(o.status, await o.clone().text()).toBe(200);
    const key = new SoftAuthenticator();
    const v = await to("/signin/passkey/verify", { response: key.create(((await o.json()) as { options: never }).options) }, o.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "));
    expect(v.status, await v.clone().text()).toBe(200);
    expect(await v.json()).toEqual({ redirect: "/setup" });
    expect(workspaceOfPasskey((key.get({ challenge: "x" }).response as { userHandle?: string }).userHandle)).toMatch(/^web-person-/);
    // The page is told to start with the link (the form itself appears once the browser switches to "create").
    expect((await (await fetch(`${origin}/signin?new`)).text())).toContain("emailFirst:true");
  });
});
