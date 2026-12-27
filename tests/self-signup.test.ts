/**
 * ORG-14: self sign-up with an email.
 *   - a new person registers with a Gmail or business email and no invitation: a new workspace, with
 *     them as its first user and Superuser
 *   - an existing workspace is joined only with an invitation: knowing its name, sharing its email
 *     domain or finding it invited-but-empty lets nobody in
 *   - the email proves nothing until its confirmation link is opened
 *   - signing in needs no workspace name: the passkey carries it
 * The web tier's part runs against the built web app (cd apps/web && npx vite build); skipped without a build.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildServer, type Cell } from "@kuber/core";
import { ANY_WORKSPACE, newWorkspaceId, passkeyUserId, workspaceOfPasskey } from "@kuber/auth/workspace-id";
import { identityStream } from "@kuber/identity";
import { MemoryMailer } from "../apps/core/src/mailer.ts";
import { settleRecoveryMail } from "../apps/core/src/recovery-routes.ts";
import { CORE_AUTH_SECRET, SoftAuthenticator, b64u, signedInject, startCell } from "./helpers.ts";

const clock = { value: "2026-12-08" };
const mail = new MemoryMailer();
let cell: Cell, app: FastifyInstance, stop: () => Promise<void>, send: ReturnType<typeof signedInject>;
const ceremony = (tenant: string, path: string, payload: unknown = {}) =>
  send({ method: "POST", url: `/v1/tenants/${tenant}/identity/${path}`, tenant, principal: null, payload });
async function signUp(tenant: string, displayName: string, email: string, key = new SoftAuthenticator()) {
  const options = await ceremony(tenant, "registration/options", { displayName, email });
  if (options.statusCode !== 200) return { key, options, done: options };
  return { key, options, done: await ceremony(tenant, "registration/verify", { displayName, email, response: key.create(options.json()) }) };
}

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  app = buildServer(cell, { clock: () => clock.value, auth: { secret: CORE_AUTH_SECRET }, mailer: mail, publicUrl: "https://kuber.example.com", signupEmailFirst: false });   // the direct sign-up; email first: signup-duplicates.test.ts
  send = signedInject(app);
});
afterAll(async () => { await app?.close(); await stop?.(); });

describe("workspace ids (ORG-14)", () => {
  it("a new workspace's id is the person's name and random characters", () => {
    expect(newWorkspaceId("Priya Rao")).toMatch(/^priya-rao-[a-z2-9]{8}$/);
    expect(newWorkspaceId("José")).toMatch(/^jose-/);
    expect(newWorkspaceId("लक्ष्मी")).toMatch(/^workspace-[a-z2-9]{8}$/);
    expect(newWorkspaceId("Priya Rao")).not.toBe(newWorkspaceId("Priya Rao"));
    expect(newWorkspaceId("x".repeat(80)).length).toBeLessThan(50);
  });
  it("a passkey's user id carries its workspace; an older or altered one carries none", () => {
    expect(workspaceOfPasskey(b64u(Buffer.from(passkeyUserId("priya-rao-abcd2345"))))).toBe("priya-rao-abcd2345");
    expect(passkeyUserId("a")).not.toEqual(passkeyUserId("a"));
    expect(passkeyUserId("a".repeat(63)).length).toBeLessThanOrEqual(64);
    expect(workspaceOfPasskey(b64u(Buffer.from(passkeyUserId("a".repeat(63)))))).toBeNull();
    expect(workspaceOfPasskey(b64u(randomBytes(32)))).toBeNull();
    expect(workspaceOfPasskey(b64u(Buffer.concat([Buffer.from([0x4b]), randomBytes(8), Buffer.from("../x")])))).toBeNull();
    expect(workspaceOfPasskey(undefined)).toBeNull();
  });
});

describe("self sign-up (ORG-14)", () => {
  it.each([["Priya Rao", "priya.rao@gmail.com"], ["Arjun Mehta", "arjun@mehta-traders.co.in"]])("%s registers with %s and no invitation, as the Superuser of a new workspace", async (name, email) => {
    const tenant = newWorkspaceId(name);
    const { options, done } = await signUp(tenant, name, email);
    expect(options.json().user.name).toBe(email);                                          // what the device shows
    expect(done.statusCode, done.body).toBe(201);
    expect(done.json()).toMatchObject({ tenant, role: "superuser", books: null });
    expect(done.body).not.toContain("token");
    await settleRecoveryMail(app);
    expect(mail.outbox.at(-1)).toMatchObject({ to: email });
    expect(JSON.stringify(await cell.store.readStream(tenant, identityStream(tenant)))).not.toContain(email);
  });

  it("the email counts only once its link is opened", async () => {
    const tenant = newWorkspaceId("Nila");
    const { done } = await signUp(tenant, "Nila", "nila@gmail.com");
    const principal = done.json().principal;
    await settleRecoveryMail(app);
    expect(await cell.identity.emailRecovery.addressOf(tenant, principal)).toBeNull();
    const code = /&code=([A-Za-z0-9_-]+)/.exec(mail.outbox.at(-1)!.text)![1];
    expect((await ceremony(tenant, "recovery-email/confirm", { code })).statusCode).toBe(200);
    expect(await cell.identity.emailRecovery.addressOf(tenant, principal)).toBe("nila@gmail.com");
  });

  it("refuses something that is not one email address", async () => {
    for (const email of ["", "nobody", "a@b", "a@x.com, b@x.com"]) {
      const { options } = await signUp(newWorkspaceId("Bad"), "Bad", email);
      expect(options.statusCode, email).toBe(400);
      expect(options.json().error).toBe("bad_email");
    }
  });

  it("an existing workspace cannot be joined without an invitation, by name or by email domain", async () => {
    const tenant = newWorkspaceId("Kavya");
    expect((await signUp(tenant, "Kavya", "kavya@acme.in")).done.statusCode).toBe(201);
    for (const email of ["colleague@acme.in", "kavya@acme.in"]) {
      const { done } = await signUp(tenant, "Colleague", email);
      expect(done.statusCode).toBe(409);
      expect(done.json().error).toBe("workspace_taken");
    }
    // Options fetched while it was free do not help once it is taken.
    const race = newWorkspaceId("Race"), late = new SoftAuthenticator();
    const held = (await ceremony(race, "registration/options", { displayName: "Late", email: "l@gmail.com" })).json();
    expect((await signUp(race, "First", "f@gmail.com")).done.statusCode).toBe(201);
    expect((await ceremony(race, "registration/verify", { displayName: "Late", email: "l@gmail.com", response: late.create(held) })).statusCode).toBe(409);
    expect((await cell.identity.members(tenant)).length).toBe(1);
  });

  it("the second user joins with an invitation, with the role it names", async () => {
    const tenant = newWorkspaceId("Meera");
    const owner = (await signUp(tenant, "Meera", "meera@gmail.com")).done.json().principal;
    const inv = await cell.identity.invite(tenant, owner, { role: "staff", displayName: "Dev" });
    const key = new SoftAuthenticator();
    const o = (await ceremony(tenant, "registration/options", { displayName: "Dev", enrolment: inv.token })).json();
    const r = await ceremony(tenant, "registration/verify", { displayName: "Dev", enrolment: inv.token, response: key.create(o) });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ tenant, principal: "staff:dev", role: "staff" });
    expect((await ceremony(tenant, "registration/options", { displayName: "Dev", enrolment: inv.token })).statusCode).toBe(403);   // once
    expect((await ceremony(newWorkspaceId("Other"), "registration/options", { displayName: "Dev", enrolment: inv.token })).statusCode).toBe(403);
  });

  it("a workspace the operator has invited someone to cannot be claimed by anyone else", async () => {
    const tenant = newWorkspaceId("Reserved");
    await cell.identity.invite(tenant, "system:operator", { role: "superuser", displayName: "Rightful Owner" });
    const { done } = await signUp(tenant, "Claimer", "claimer@gmail.com");
    expect(done.statusCode).toBe(409);
  });
});

describe("sign-in without a workspace name (ORG-14)", () => {
  it("a challenge issued for no workspace signs in once, only with a passkey of the workspace named", async () => {
    const a = newWorkspaceId("Asha"), b = newWorkspaceId("Bala");
    const { key } = await signUp(a, "Asha", "asha@gmail.com");
    await signUp(b, "Bala", "bala@gmail.com");
    const options = async () => (await ceremony(ANY_WORKSPACE, "authentication/options")).json();
    const assertion = key.get(await options());
    expect(workspaceOfPasskey((assertion.response as { userHandle?: string }).userHandle)).toBe(a);
    expect((await ceremony(b, "authentication/verify", { response: assertion })).statusCode).toBe(401);
    const ok = await ceremony(a, "authentication/verify", { response: assertion });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().principal).toBe("superuser:asha");
    expect((await ceremony(a, "authentication/verify", { response: assertion })).statusCode).toBe(401);   // once
  });

  it("nothing can be created in or signed in to the placeholder workspace", async () => {
    expect((await ceremony(ANY_WORKSPACE, "registration/options", { displayName: "X Y", email: "x@gmail.com" })).statusCode).toBe(400);
    const { key } = await signUp(newWorkspaceId("Zed"), "Zed", "zed@gmail.com");
    const o = (await ceremony(ANY_WORKSPACE, "authentication/options")).json();
    expect((await ceremony(ANY_WORKSPACE, "authentication/verify", { response: key.get(o) })).statusCode).toBe(400);
  });
});

// ---------------------------------------------------------------- through the web app
const BUILD = join(import.meta.dirname, "..", "apps/web/build/index.js");
describe.skipIf(!existsSync(BUILD))("sign-up through the web app (ORG-14)", () => {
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

  const post = (path: string, body: unknown, cookie = "") => fetch(`${origin}${path}`, { method: "POST", headers: { "content-type": "application/json", origin, cookie }, body: JSON.stringify(body) });
  async function ceremonyThroughWeb(body: object, respond: (o: never) => unknown) {
    const o = await post("/signin/passkey/options", body);
    if (!o.ok) return o;
    return post("/signin/passkey/verify", { response: respond(((await o.json()) as { options: never }).options) }, o.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "));
  }

  it("registers with an email alone, signs in with the passkey alone, and ignores a workspace named without a code", async () => {
    const victim = newWorkspaceId("Victim"), free = "a-name-someone-wants";
    await signUp(victim, "Victim", "victim@acme.in");
    const key = new SoftAuthenticator();
    const r = await ceremonyThroughWeb({ mode: "register", name: "Intruder", email: "intruder@acme.in", workspace: victim }, (o) => key.create(o));
    expect(r.status, await r.clone().text()).toBe(200);
    expect(await r.json()).toEqual({ redirect: "/setup" });
    expect(r.headers.getSetCookie().some((c) => c.startsWith("kuber_session="))).toBe(true);
    expect((await cell.identity.members(victim)).map((m) => m.principal)).toEqual(["superuser:victim"]);
    const own = workspaceOfPasskey((key.get({ challenge: "x" }).response as { userHandle?: string }).userHandle)!;
    expect(own).toMatch(/^intruder-/);
    const other = await ceremonyThroughWeb({ mode: "register", name: "Squatter", email: "s@gmail.com", workspace: free }, (o) => new SoftAuthenticator().create(o));
    expect(other.status).toBe(200);
    expect(await cell.identity.members(free)).toEqual([]);
    const back = await ceremonyThroughWeb({ mode: "signin" }, (o) => key.get(o));
    expect(back.status, await back.clone().text()).toBe(200);
  });

  it("asks for an email, and for an invitation to join", async () => {
    expect((await post("/signin/passkey/options", { mode: "register", name: "No Email" })).status).toBe(400);
    expect((await post("/signin/passkey/options", { mode: "register", name: "No Email", email: "nope" })).status).toBe(400);
    const tenant = newWorkspaceId("Team");
    const owner = (await signUp(tenant, "Team", "team@acme.in")).done.json().principal;
    expect((await post("/signin/passkey/options", { mode: "register", workspace: tenant, name: "Dev", code: "x".repeat(32) })).status).toBe(403);
    const inv = await cell.identity.invite(tenant, owner, { role: "staff", displayName: "Dev" });
    const r = await ceremonyThroughWeb({ mode: "register", workspace: tenant, name: "Dev", code: inv.token }, (o) => new SoftAuthenticator().create(o));
    expect(r.status, await r.clone().text()).toBe(200);
    expect((await cell.identity.members(tenant)).map((m) => m.principal).sort()).toEqual(["staff:dev", "superuser:team"]);
  });

  it("a passkey from before ORG-14 is asked for its workspace, then signs in", async () => {
    const tenant = newWorkspaceId("Older");
    const { key } = await signUp(tenant, "Older", "older@gmail.com");
    const old = (o: { challenge: string }) => { const a = key.get(o); (a.response as { userHandle?: string }).userHandle = b64u(Buffer.alloc(32, 1)); return a; };
    expect((await ceremonyThroughWeb({ mode: "signin" }, old)).status).toBe(409);
    expect((await ceremonyThroughWeb({ mode: "signin", workspace: tenant }, old)).status).toBe(200);
  });
});
