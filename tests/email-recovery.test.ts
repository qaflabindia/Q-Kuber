/**
 * ORG-07: self-service account reset by email.
 *   - a member sets a recovery email (fresh step-up), confirmed by a one-time link before it counts
 *   - a reset asked for on the sign-in page answers the same whether or not the address matched;
 *     a matching verified address gets a one-time, 30-minute link that registers a new passkey for
 *     the SAME principal and revokes the old passkeys and paired devices
 *   - only the newest link works; rate limits; a superuser can turn reset by email off; no mail
 *     service means a clear 503; a role change carries the address; nothing is created for a
 *     workspace name someone merely typed; events never carry the address
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer, type Cell } from "@kuber/core";
import { identityStream } from "@kuber/identity";
import { MemoryMailer, composeMail, msg91Mailer, mailerFromEnv } from "../apps/core/src/mailer.ts";
import { settleRecoveryMail } from "../apps/core/src/recovery-routes.ts";
import { CORE_AUTH_SECRET, SoftAuthenticator, b64u, signedInject, startCell, type SignedRequest } from "./helpers.ts";

const T = "mailrec";
const P = { owner: "superuser:ravi", asha: "controller:asha", kiran: "staff:kiran" };
const clock = { value: "2026-11-14" };
let cell: Cell, app: FastifyInstance, bare: FastifyInstance, stop: () => Promise<void>;
let send: ReturnType<typeof signedInject>, sendBare: ReturnType<typeof signedInject>;
const mail = new MemoryMailer();
const keys: Record<string, SoftAuthenticator> = {};

const as = (principal: string | null, method: SignedRequest["method"], url: string, payload?: unknown, stepUpAt?: number, tenant = T) =>
  send({ method, url: `/v1/tenants/${tenant}${url}`, tenant, principal, payload, stepUpAt });
const ceremony = (path: string, payload: unknown, tenant = T) => as(null, "POST", `/identity/${path}`, payload, undefined, tenant);
const codeIn = (text: string, path: string) => {
  const m = new RegExp(`${path}#workspace=([^&\\s]+)&code=([A-Za-z0-9_-]+)`).exec(text);
  return m ? { workspace: decodeURIComponent(m[1]!), code: m[2]! } : null;
};
const last = () => mail.outbox.at(-1)!;
async function signInWorks(auth: SoftAuthenticator) {
  const a = (await ceremony("authentication/options", {})).json();
  return (await ceremony("authentication/verify", { response: auth.get(a) })).statusCode === 200;
}
async function setEmail(principal: string, email: string) {
  const r = await as(principal, "PUT", "/me/recovery-email", { email }, Date.now());
  expect(r.statusCode, r.body).toBe(200);
  const c = codeIn(last().text, "/signin/confirm-email")!;
  const ok = await ceremony("recovery-email/confirm", { code: c.code });
  expect(ok.statusCode, ok.body).toBe(200);
}
async function requestReset(email: string, tenant = T) {
  const r = await ceremony("recovery/request", { email }, tenant);
  await settleRecoveryMail(app);
  return r;
}

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  app = buildServer(cell, { clock: () => clock.value, auth: { secret: CORE_AUTH_SECRET }, mailer: mail, publicUrl: "https://kuber.example.com/", signupEmailFirst: false });
  bare = buildServer(cell, { clock: () => clock.value, auth: { secret: CORE_AUTH_SECRET }, mailer: null, publicUrl: "https://kuber.example.com" });
  send = signedInject(app); sendBare = signedInject(bare);
  keys[P.owner] = new SoftAuthenticator();
  const o = (await ceremony("registration/options", { displayName: "Ravi" })).json();
  expect((await ceremony("registration/verify", { displayName: "Ravi", response: keys[P.owner]!.create(o) })).json().principal).toBe(P.owner);
  for (const [p, name] of [[P.asha, "Asha"], [P.kiran, "Kiran"]] as const) {
    const inv = await cell.identity.invite(T, P.owner, { role: p.split(":")[0] as "controller", displayName: name, principal: p });
    keys[p] = new SoftAuthenticator();
    const ro = (await ceremony("registration/options", { displayName: name, enrolment: inv.token })).json();
    expect((await ceremony("registration/verify", { displayName: name, enrolment: inv.token, response: keys[p]!.create(ro) })).statusCode).toBe(201);
  }
});
afterAll(async () => { await app?.close(); await bare?.close(); await stop?.(); });

describe("recovery email (ORG-07)", () => {
  it("needs a fresh passkey step-up, and counts only once its confirmation link is opened", async () => {
    expect((await as(P.asha, "PUT", "/me/recovery-email", { email: "asha@example.com" })).statusCode).toBe(403);
    expect((await as(P.asha, "PUT", "/me/recovery-email", { email: "not an address" }, Date.now())).statusCode).toBe(400);
    const r = await as(P.asha, "PUT", "/me/recovery-email", { email: " Asha@Example.com " }, Date.now());
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ email: null, pending: "a•••@example.com", emailRecovery: true, mailConfigured: true });
    expect(last().to).toBe("asha@example.com");
    const c = codeIn(last().text, "/signin/confirm-email")!;
    expect(c.workspace).toBe(T);
    expect(last().html).toContain("https://kuber.example.com/signin/confirm-email#workspace=");
    // Until confirmed, a reset to that address sends nothing.
    const before = mail.outbox.length;
    await requestReset("asha@example.com");
    expect(mail.outbox.length).toBe(before);
    const ok = await ceremony("recovery-email/confirm", { code: c.code });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toEqual({ principal: P.asha, email: "a•••@example.com" });
    expect((await ceremony("recovery-email/confirm", { code: c.code })).statusCode).toBe(403);       // once
    expect((await as(P.asha, "GET", "/me/recovery-email")).json()).toMatchObject({ email: "asha@example.com", pending: null });
    const events = await cell.store.readStream(T, identityStream(T));
    expect(events.filter((e) => e.type === "RecoveryEmailChanged").map((e) => e.data)).toEqual([
      { principal: P.asha, change: "requested" }, { principal: P.asha, change: "verified" }]);
    expect(JSON.stringify(events)).not.toContain("asha@example.com");
  });

  it("one address recovers one person per workspace", async () => {
    const r = await as(P.kiran, "PUT", "/me/recovery-email", { email: "asha@example.com" }, Date.now());
    expect(r.statusCode).toBe(200);
    const c = codeIn(last().text, "/signin/confirm-email")!;
    expect((await ceremony("recovery-email/confirm", { code: c.code })).statusCode).toBe(409);
  });
});

describe("reset by email (ORG-07)", () => {
  it("answers the same whether or not the address belongs to anyone", async () => {
    const n = mail.outbox.length;
    const unknown = await requestReset("nobody@example.com");
    const known = await requestReset("asha@example.com");
    expect(unknown.statusCode).toBe(202);
    expect(known.statusCode).toBe(202);
    expect(unknown.json()).toEqual(known.json());
    expect(mail.outbox.length).toBe(n + 1);
    expect(last().to).toBe("asha@example.com");
    expect(last().subject).toBe("Reset your Q-Kuber passkey");
  });

  it("the link registers a new passkey for the same member and revokes the old ones and paired devices", async () => {
    const link = codeIn(last().text, "/signin/reset")!;
    expect(link.workspace).toBe(T);
    // A paired device is signed out with the passkeys.
    await cell.store.tenantTx(T, (tx) => tx`INSERT INTO identity.devices (tenant_id, device_id, principal, public_key, name)
      VALUES (${T}, ${"dev-asha"}, ${P.asha}, ${Buffer.alloc(65, 4)}, ${"x"})`);
    const old = keys[P.asha]!;
    const fresh = new SoftAuthenticator();
    const o = await ceremony("registration/options", { enrolment: link.code });                    // no name needed: the code names her
    expect(o.statusCode, o.body).toBe(200);
    expect(o.json().user.displayName).toBe("Asha");
    const done = await ceremony("registration/verify", { enrolment: link.code, response: fresh.create(o.json()) });
    expect(done.statusCode, done.body).toBe(201);
    expect(done.json()).toMatchObject({ principal: P.asha, role: "controller" });
    keys[P.asha] = fresh;
    expect(await signInWorks(old)).toBe(false);
    expect(await signInWorks(fresh)).toBe(true);
    expect((await ceremony("registration/options", { enrolment: link.code })).statusCode).toBe(403);   // once
    const [d] = await cell.store.tenantTx(T, (tx) => tx<{ revoked_at: Date | null }[]>`SELECT revoked_at FROM identity.devices WHERE tenant_id = ${T} AND device_id = 'dev-asha'`);
    expect(d!.revoked_at).not.toBeNull();
    const audit = await cell.store.readStream(T, identityStream(T));
    const issued = audit.filter((e) => e.type === "RecoveryIssued").at(-1)!;
    expect(issued).toMatchObject({ meta: { principal: "system:email-recovery" }, data: { principal: P.asha, channel: "email", revokeExisting: true } });
    expect(audit.filter((e) => e.type === "RecoveryCompleted").at(-1)!.data).toMatchObject({ principal: P.asha, credentialId: b64u(fresh.credId), revokedCredentials: [b64u(old.credId)] });
    expect(audit.some((e) => e.type === "DeviceRevoked" && (e.data as { deviceId: string }).deviceId === "dev-asha")).toBe(true);
    // Her recovery address is told.
    await settleRecoveryMail(app);
    expect(last()).toMatchObject({ to: "asha@example.com", subject: "Your Q-Kuber passkey was reset" });
    expect(last().text).toMatch(/1 earlier passkey was revoked and 1 paired device was signed out/);
  });

  it("only the newest link works, and requests are rate limited per address", async () => {
    await setEmail(P.kiran, "kiran@example.com");
    await requestReset("kiran@example.com");
    const first = codeIn(last().text, "/signin/reset")!;
    await requestReset("kiran@example.com");
    const second = codeIn(last().text, "/signin/reset")!;
    expect(second.code).not.toBe(first.code);
    expect((await ceremony("registration/options", { enrolment: first.code })).statusCode).toBe(403);
    expect((await ceremony("registration/options", { enrolment: second.code })).statusCode).toBe(200);
    const n = mail.outbox.length;
    await requestReset("kiran@example.com");          // third in the window: per-member cap (3 an hour) and per-address (3 in 15 minutes)
    expect(mail.outbox.length).toBe(n + 1);
    await requestReset("kiran@example.com");
    expect(mail.outbox.length).toBe(n + 1);           // limited, and the answer is still 202
  });

  it("a superuser can turn reset by email off", async () => {
    const off = await as(P.owner, "PUT", "/settings/separation", { soloSuperuser: false, sodLimitPaise: null, emailRecovery: false });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json()).toMatchObject({ emailRecovery: false });
    await setEmail(P.owner, "ravi@example.com");
    const n = mail.outbox.length;
    expect((await requestReset("ravi@example.com")).statusCode).toBe(202);
    expect(mail.outbox.length).toBe(n);
    await as(P.owner, "PUT", "/settings/separation", { soloSuperuser: false, sodLimitPaise: null, emailRecovery: true });
    await requestReset("ravi@example.com");
    expect(mail.outbox.length).toBe(n + 1);
  });

  it("a role change carries the address to the new principal", async () => {
    const m = await cell.identity.changeMember(T, P.owner, P.kiran, { role: "treasurer" });
    expect(m.principal).toBe("treasurer:kiran");
    expect(await cell.identity.emailRecovery.addressOf(T, "treasurer:kiran")).toBe("kiran@example.com");
    expect(await cell.identity.emailRecovery.addressOf(T, P.kiran)).toBeNull();
  });

  it("never creates anything for a workspace name someone merely typed", async () => {
    expect((await requestReset("x@example.com", "no-such-place")).statusCode).toBe(202);
    const [k] = await cell.store.tenantTx("no-such-place", (tx) => tx`SELECT count(*)::int AS n FROM keys.tenant_keys WHERE tenant_id = 'no-such-place'`).catch(() => [{ n: 0 }]);
    expect((k as { n: number }).n).toBe(0);
  });

  it("without a mail service the sign-in page is told plainly", async () => {
    const r = await sendBare({ method: "POST", url: `/v1/tenants/${T}/identity/recovery/request`, tenant: T, principal: null, payload: { email: "asha@example.com" } });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toMatchObject({ error: "email_not_configured" });
    const g = await sendBare({ method: "GET", url: `/v1/tenants/${T}/me/recovery-email`, tenant: T, principal: P.owner });
    expect(g.json()).toMatchObject({ mailConfigured: false });
  });

  it("operator tooling can set a verified address; removing one needs a step-up and tells the old address", async () => {
    await cell.identity.emailRecovery.operatorSet(T, "operator:cli", P.asha, "asha.new@example.com");
    expect(await cell.identity.emailRecovery.addressOf(T, P.asha)).toBe("asha.new@example.com");
    expect((await as(P.asha, "POST", "/me/recovery-email/remove", {})).statusCode).toBe(403);
    const r = await as(P.asha, "POST", "/me/recovery-email/remove", {}, Date.now());
    expect(r.json()).toMatchObject({ email: null });
    await settleRecoveryMail(app);
    expect(last()).toMatchObject({ to: "asha.new@example.com", subject: "Your Q-Kuber recovery email was removed" });
  });
});

describe("mail transports", () => {
  it("MSG91 (as LENS uses it) fills one registered template; SMTP refuses plaintext to a remote host", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const m = msg91Mailer({ apiKey: "k", from: "Q-Kuber <no-reply@mail.example.com>", templateId: "kuber_notice",
      fetch: (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response("{}", { status: 200 }); }) as typeof fetch });
    await m.send(composeMail("a@example.com", "Reset", ["Hello"], { url: "https://x/signin/reset#c", label: "Go" }, "Ignore"));
    expect(calls[0]!.url).toBe("https://api.msg91.com/api/v5/email/send");
    expect((calls[0]!.init.headers as Record<string, string>).authkey).toBe("k");
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({ template_id: "kuber_notice", domain: "mail.example.com", from: { email: "no-reply@mail.example.com" },
      recipients: [{ to: [{ email: "a@example.com" }], variables: { subject: "Reset", message: "Hello", link: "https://x/signin/reset#c", link_label: "Go", note: "Ignore", app_name: "Q-Kuber" } }] });
    const bad = msg91Mailer({ apiKey: "k", from: "no-reply@mail.example.com", templateId: "t", fetch: (async () => new Response("a@example.com", { status: 401 })) as unknown as typeof fetch });
    await expect(bad.send(composeMail("a@example.com", "s", ["b"]))).rejects.toThrow(/HTTP 401\)$/);
    expect(mailerFromEnv({})).toBeNull();
    expect(() => mailerFromEnv({ MSG91_API_KEY: "k" })).toThrow(/TEMPLATE_ID/);
    expect(mailerFromEnv({ MSG91_API_KEY: "k", MSG91_EMAIL_FROM: "n@d.example", MSG91_EMAIL_TEMPLATE_ID: "t" })!.name).toBe("msg91 d.example");
    expect(mailerFromEnv({ KUBER_SMTP_URL: "smtp://mailpit:1025" })!.name).toMatch(/^smtp mailpit/);
    expect(() => mailerFromEnv({ KUBER_SMTP_URL: "http://x" })).toThrow(/smtp/);
  });
});
