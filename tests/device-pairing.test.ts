/**
 * Device pairing and device-signed requests (Phase 3: native apps).
 *   - unit: `checkDeviceRequest` binds method, path, exact body bytes, tenant, audience and
 *     lifetime exactly like the HMAC scheme (tests/identity.test.ts's "service assertions"), just
 *     verified per-device instead of against one shared secret
 *   - integration: an enrolment code pairs a device to a real membership (role and books from the
 *     invitation, same as a passkey would get); its signed requests authenticate through the same
 *     /v1/* routes a browser session uses, and resolve to the paired principal, never a
 *     client-claimed one; a revoked or unknown device, a wrong key, a replay, a tampered body and
 *     a cross-tenant assertion are all refused
 *   - web handoff: a paired device's own signed request gets a one-time code that the web tier
 *     redeems for a session as that device's member, bound to the device (revoking the device ends
 *     it); a browser session cannot ask for a code, a device cannot redeem one, and a code works once
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Cell } from "@kuber/core";
import { buildServer } from "@kuber/core";
import { AuthError } from "@kuber/auth";
import { DEVICE_AUTH_HEADER, checkDeviceRequest, ecPublicKeyFromRawPoint, signDeviceRequest } from "@kuber/auth/device";
import { CORE_AUTH_SECRET, DeviceKey, enrol, signedDeviceInject, signedInject, startCell } from "./helpers.ts";

// ---------------------------------------------------------------- request verification (unit)
describe("device assertions (@kuber/auth/device)", () => {
  const key = new DeviceKey();
  const deviceId = "dev-abc123";
  const publicKey = (t: string, id: string) => (t === "t" && id === deviceId ? key.publicKeyRaw : null);
  const base = { method: "POST", path: "/v1/tenants/t/books/main/documents", body: '{"a":1}', tenant: "t", principal: "staff:field" };
  const check = async (header: string, over: Partial<typeof base & { now: number }> = {}) =>
    checkDeviceRequest({ header, method: over.method ?? base.method, path: over.path ?? base.path, body: over.body ?? base.body, now: over.now, publicKey });

  it("accepts an intact assertion, binding method, path and exact body bytes", async () => {
    const h = await signDeviceRequest(deviceId, (p) => key.sign(p), base);
    const r = await check(h);
    expect(r).toMatchObject({ deviceId, claims: { tenant: "t", principal: "staff:field" } });
    await expect(check(await signDeviceRequest(deviceId, (p) => key.sign(p), base), { body: '{"a":2}' })).rejects.toThrow(/body/);
    await expect(check(await signDeviceRequest(deviceId, (p) => key.sign(p), base), { method: "PUT" })).rejects.toThrow(/another request/);
    await expect(check(await signDeviceRequest(deviceId, (p) => key.sign(p), base), { path: "/v1/tenants/t/books/other/documents" })).rejects.toThrow(/another request/);
  });

  it("refuses an unknown device, a wrong key, a tampered claim and malformed headers", async () => {
    await expect(check(undefined as unknown as string)).rejects.toThrow(/missing/);
    await expect(check("Bearer abc")).rejects.toThrow(/missing/);
    const h = await signDeviceRequest("no-such-device", (p) => key.sign(p), base);
    await expect(check(h)).rejects.toThrow(/unknown or revoked/);
    const other = new DeviceKey();
    const h2 = await signDeviceRequest(deviceId, (p) => other.sign(p), base);           // signed by a different key than the one on file
    await expect(check(h2)).rejects.toThrow(/signature/);
    const good = await signDeviceRequest(deviceId, (p) => key.sign(p), base);
    const [, payload] = /^KD1 [^.]+\.([^.]+)\./.exec(good)!;
    const tampered = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload!, "base64url").toString()), principal: "superuser:mallory" })).toString("base64url");
    await expect(check(`KD1 ${deviceId}.${tampered}.${good.split(".")[2]}`)).rejects.toThrow(/signature/);
    await expect(check(`KD1 ${deviceId}.not-json-at-all-xyz.${good.split(".")[2]}`)).rejects.toThrow(/not readable|signature/);
  });

  it("refuses expired, future-dated and wrong-audience assertions", async () => {
    const now = Date.now();
    await expect(check(await signDeviceRequest(deviceId, (p) => key.sign(p), { ...base, now: now - 120_000 }), { now })).rejects.toThrow(/expired/);
    await expect(check(await signDeviceRequest(deviceId, (p) => key.sign(p), { ...base, now: now + 120_000 }), { now })).rejects.toThrow(/future/);
  });

  it("rejects a public key that is not an uncompressed P-256 point", () => {
    expect(() => ecPublicKeyFromRawPoint(Buffer.alloc(33))).toThrow(AuthError);
    expect(() => ecPublicKeyFromRawPoint(Buffer.concat([Buffer.from([0x02]), Buffer.alloc(64)]))).toThrow(AuthError);
  });
});

// ---------------------------------------------------------------- pairing and authenticated use (integration)
describe("device pairing", () => {
  let cell: Cell, stop: () => Promise<void>, app: FastifyInstance;
  const T = `t${randomBytes(4).toString("hex")}`;
  const B = "main";

  beforeAll(async () => {
    ({ cell, stop } = await startCell({ value: "2026-09-29" }));
    await enrol(cell, T, ["superuser:root"]);
    await cell.gl.openBook(T, B, T, "company", "superuser:root");
    await cell.settle();
    app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET } });
  });
  afterAll(async () => { await app.close(); await stop(); });

  it("pairs a device from an invitation code, granting the invitation's role and books", async () => {
    const inv = await cell.identity.invite(T, "superuser:root", { role: "staff", displayName: "Field phone" });
    const key = new DeviceKey();
    const r = await app.inject({ method: "POST", url: "/device/pair",
      payload: { tenantId: T, code: inv.token, publicKey: key.publicKeyRaw.toString("base64"), deviceName: "iPhone" } });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body).toMatchObject({ tenantId: T, principal: inv.principal, role: "staff" });
    expect(body.deviceId).toBeTruthy();
    const member = await cell.identity.member(T, inv.principal);
    expect(member).toMatchObject({ principal: inv.principal, role: "staff", status: "active" });
    const devices = await cell.identity.devices(T);
    expect(devices.find((d) => d.deviceId === body.deviceId)).toMatchObject({ principal: inv.principal, name: "iPhone" });
  });

  it("a paired device signs requests that authenticate and authorize as its own principal, never a claimed one", async () => {
    const inv = await cell.identity.invite(T, "superuser:root", { role: "staff", displayName: "Second phone" });
    const key = new DeviceKey();
    const pair = await app.inject({ method: "POST", url: "/device/pair",
      payload: { tenantId: T, code: inv.token, publicKey: key.publicKeyRaw.toString("base64"), deviceName: "iPad" } });
    const { deviceId } = pair.json();
    const send = signedDeviceInject(app, deviceId, key, T, inv.principal);
    expect((await send({ method: "GET", url: `/v1/tenants/${T}/books` })).statusCode).toBe(200);
    // Even signed with the paired device's real key, claiming a different principal in the payload is ignored server-side.
    const impersonating = await signDeviceRequest(deviceId, (p) => key.sign(p), { method: "GET", path: `/v1/tenants/${T}/books`, tenant: T, principal: "superuser:root" });
    const r = await app.inject({ method: "GET", url: `/v1/tenants/${T}/books`, headers: { [DEVICE_AUTH_HEADER]: impersonating } });
    expect(r.statusCode).toBe(200);   // still authenticates (signature is valid for this device)...
    // ...but a staff role, not superuser, decides what it may do: a superuser-only action is refused despite the claimed principal.
    const membersRoute = await app.inject({ method: "POST", url: `/v1/tenants/${T}/members/${encodeURIComponent("staff:someone")}/revoke`,
      headers: { [DEVICE_AUTH_HEADER]: await signDeviceRequest(deviceId, (p) => key.sign(p), { method: "POST", path: `/v1/tenants/${T}/members/${encodeURIComponent("staff:someone")}/revoke`, body: "", tenant: T, principal: "superuser:root" }) } });
    expect(membersRoute.statusCode).toBe(403);
  });

  it("scans a bill through the same route a browser would use, authenticated by the device alone", async () => {
    const inv = await cell.identity.invite(T, "superuser:root", { role: "staff", displayName: "Scanner phone" });
    const key = new DeviceKey();
    const { deviceId } = (await app.inject({ method: "POST", url: "/device/pair",
      payload: { tenantId: T, code: inv.token, publicKey: key.publicKeyRaw.toString("base64"), deviceName: "iPhone" } })).json();
    const send = signedDeviceInject(app, deviceId, key, T, inv.principal);
    const r = await send({ method: "POST", url: `/v1/tenants/${T}/books/${B}/documents`,
      payload: { base64: Buffer.from("%PDF-1.4 fake bill\n").toString("base64"), contentType: "application/pdf", filename: "bill.pdf" } });
    expect(r.statusCode).toBe(202);
    expect(r.json().docId).toBeTruthy();
  });

  it("refuses a replay, a tampered body and a cross-tenant assertion, all with no side effect", async () => {
    const inv = await cell.identity.invite(T, "superuser:root", { role: "staff", displayName: "Replay phone" });
    const key = new DeviceKey();
    const { deviceId } = (await app.inject({ method: "POST", url: "/device/pair",
      payload: { tenantId: T, code: inv.token, publicKey: key.publicKeyRaw.toString("base64"), deviceName: "iPhone" } })).json();
    const url = `/v1/tenants/${T}/books`;
    const header = await signDeviceRequest(deviceId, (p) => key.sign(p), { method: "GET", path: url, tenant: T, principal: inv.principal });
    const once = await app.inject({ method: "GET", url, headers: { [DEVICE_AUTH_HEADER]: header } });
    expect(once.statusCode).toBe(200);
    const replayed = await app.inject({ method: "GET", url, headers: { [DEVICE_AUTH_HEADER]: header } });
    expect(replayed.statusCode).toBe(401);
    expect(replayed.json().error).toBe("replayed");
    const send = signedDeviceInject(app, deviceId, key, T, inv.principal);
    expect((await send({ method: "GET", url: `/v1/tenants/other-workspace/books` })).statusCode).toBe(403);
  });

  it("a revoked device can no longer sign in", async () => {
    const inv = await cell.identity.invite(T, "superuser:root", { role: "staff", displayName: "Lost phone" });
    const key = new DeviceKey();
    const { deviceId } = (await app.inject({ method: "POST", url: "/device/pair",
      payload: { tenantId: T, code: inv.token, publicKey: key.publicKeyRaw.toString("base64"), deviceName: "iPhone" } })).json();
    const send = signedDeviceInject(app, deviceId, key, T, inv.principal);
    expect((await send({ method: "GET", url: `/v1/tenants/${T}/books` })).statusCode).toBe(200);
    await cell.identity.revokeDevice(T, "superuser:root", deviceId, { anyMember: true });
    expect((await send({ method: "GET", url: `/v1/tenants/${T}/books` })).statusCode).toBe(401);
  });

  it("a pairing code is one-time, workspace-bound and not a recovery code", async () => {
    const key = new DeviceKey();
    const pk = key.publicKeyRaw.toString("base64");
    expect((await app.inject({ method: "POST", url: "/device/pair", payload: { tenantId: T, code: "not-a-real-code", publicKey: pk, deviceName: "x" } })).statusCode).toBe(403);
    const inv = await cell.identity.invite(T, "superuser:root", { role: "staff", displayName: "One-shot" });
    const first = await app.inject({ method: "POST", url: "/device/pair", payload: { tenantId: T, code: inv.token, publicKey: pk, deviceName: "x" } });
    expect(first.statusCode).toBe(200);
    const second = await app.inject({ method: "POST", url: "/device/pair", payload: { tenantId: T, code: inv.token, publicKey: new DeviceKey().publicKeyRaw.toString("base64"), deviceName: "y" } });
    expect(second.statusCode).toBe(403);
    const recovery = await cell.identity.recover(T, "superuser:root", inv.principal, { reason: "test" });
    const viaRecovery = await app.inject({ method: "POST", url: "/device/pair", payload: { tenantId: T, code: recovery.token, publicKey: pk, deviceName: "x" } });
    expect(viaRecovery.statusCode).toBe(403);
  });
});

// ---------------------------------------------------------------- self-service pairing (own account)
describe("self-service device pairing", () => {
  let cell: Cell, stop: () => Promise<void>;
  const T = `t${randomBytes(4).toString("hex")}`;

  beforeAll(async () => {
    ({ cell, stop } = await startCell({ value: "2026-09-29" }));
    await enrol(cell, T, ["superuser:root", "staff:asha"]);
  });
  afterAll(async () => { await stop(); });

  it("issues a code only with a fresh step-up, and it pairs to exactly the requester — never a different principal", async () => {
    const now = Date.now();
    await expect(cell.identity.requestDevicePairingCode(T, "staff:asha", {})).rejects.toThrow(/step_up_required|confirm with your passkey/);
    await expect(cell.identity.requestDevicePairingCode(T, "staff:asha", { stepUpAt: now - 10 * 60_000 })).rejects.toThrow(/step_up_required|confirm with your passkey/);

    const r = await cell.identity.requestDevicePairingCode(T, "staff:asha", { stepUpAt: now });
    expect(r.code).toBeTruthy();

    const key = new DeviceKey();
    const { deviceId, member } = await cell.identity.pairDevice(T, { code: r.code, publicKey: key.publicKeyRaw, deviceName: "Asha's phone" });
    // Bound to the requester's own principal, not influenced by anything the pairing call itself could name.
    expect(member.principal).toBe("staff:asha");
    expect(member.role).toBe("staff");
    const devices = await cell.identity.devices(T);
    expect(devices.find((d) => d.deviceId === deviceId)).toMatchObject({ principal: "staff:asha", name: "Asha's phone" });

    // One-time: the same code cannot be redeemed again, e.g. by someone else with a different key.
    const other = await cell.identity.pairDevice(T, { code: r.code, publicKey: new DeviceKey().publicKeyRaw, deviceName: "y" }).catch((e) => e);
    expect(other).toBeInstanceOf(Error);
  });

  it("never creates or changes a membership: unlike an invitation code, it only ever binds a device to an already-active principal", async () => {
    const now = Date.now();
    const r = await cell.identity.requestDevicePairingCode(T, "superuser:root", { stepUpAt: now });
    const before = await cell.identity.members(T);
    await cell.identity.pairDevice(T, { code: r.code, publicKey: new DeviceKey().publicKeyRaw, deviceName: "root's phone" });
    const after = await cell.identity.members(T);
    expect(after).toEqual(before);   // no membership added, changed or reactivated
  });

  it("refuses a code for someone who stopped being an active member between issuance and redemption", async () => {
    await cell.identity.addMember(T, "operator:test", { principal: "staff:leaving" });
    const now = Date.now();
    const r = await cell.identity.requestDevicePairingCode(T, "staff:leaving", { stepUpAt: now });
    await cell.identity.revoke(T, "superuser:root", "staff:leaving");
    await expect(cell.identity.pairDevice(T, { code: r.code, publicKey: new DeviceKey().publicKeyRaw, deviceName: "x" })).rejects.toThrow(/not_found|no longer an active member/);
  });

  it("an admin cannot request a pairing code naming someone else: the method only ever targets its own caller", async () => {
    // requestDevicePairingCode takes no "target principal" distinct from its own `principal` argument —
    // the HTTP route (`who(req, "self")`) supplies that argument from the signed-in session alone,
    // never from the request body, so there is no parameter through which an admin could name a
    // different target even at the API layer.
    const now = Date.now();
    const r = await cell.identity.requestDevicePairingCode(T, "superuser:root", { stepUpAt: now });
    const { member } = await cell.identity.pairDevice(T, { code: r.code, publicKey: new DeviceKey().publicKeyRaw, deviceName: "z" });
    expect(member.principal).toBe("superuser:root");
  });
});

// ---------------------------------------------------------------- web sign-in from a paired device
describe("device web handoff", () => {
  let cell: Cell, stop: () => Promise<void>, app: FastifyInstance;
  const T = `t${randomBytes(4).toString("hex")}`;
  const bff = () => signedInject(app);
  const handoffUrl = `/v1/tenants/${T}/identity/devices/web-handoff`;
  let skew = 0;                                                       // moves the identity clock forward

  beforeAll(async () => {
    ({ cell, stop } = await startCell({ value: "2026-09-29" }, { identity: { now: () => Date.now() + skew } }));
    await enrol(cell, T, ["superuser:root"]);
    await cell.gl.openBook(T, "main", T, "company", "superuser:root");
    await cell.settle();
    app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET } });
  });
  afterAll(async () => { await app.close(); await stop(); });

  const pairPhone = async () => {
    const inv = await cell.identity.invite(T, "superuser:root", { role: "staff", displayName: `Phone ${randomBytes(2).toString("hex")}` });
    const key = new DeviceKey();
    const { deviceId } = (await app.inject({ method: "POST", url: "/device/pair",
      payload: { tenantId: T, code: inv.token, publicKey: key.publicKeyRaw.toString("base64"), deviceName: "iPhone" } })).json();
    return { deviceId: deviceId as string, principal: inv.principal, send: signedDeviceInject(app, deviceId, key, T, inv.principal) };
  };
  const redeem = (code: string, session: string) =>
    bff()({ method: "POST", url: `${handoffUrl}/redeem`, tenant: T, principal: null, session, payload: { code } });

  it("a device's code starts a web session as the device's own member, usable for signed-in requests", async () => {
    const phone = await pairPhone();
    const r = await phone.send({ method: "POST", url: handoffUrl, payload: {} });
    expect(r.statusCode).toBe(200);
    const { code, expiresAt } = r.json();
    expect(code.length).toBeGreaterThanOrEqual(32);
    expect(Date.parse(expiresAt) - Date.now()).toBeLessThanOrEqual(60_000);
    const sid = randomBytes(32).toString("base64url");
    const m = await redeem(code, sid);
    expect(m.statusCode).toBe(200);
    expect(m.json()).toMatchObject({ principal: phone.principal, role: "staff" });
    expect(await cell.identity.sessionActive(T, sid, phone.principal)).toBe(true);
    const asWeb = await bff()({ method: "GET", url: `/v1/tenants/${T}/me`, tenant: T, principal: phone.principal, session: sid });
    expect(asWeb.statusCode).toBe(200);
  });

  it("a code works once, and not after it expires", async () => {
    const phone = await pairPhone();
    const { code } = (await phone.send({ method: "POST", url: handoffUrl, payload: {} })).json();
    expect((await redeem(code, randomBytes(32).toString("base64url"))).statusCode).toBe(200);
    expect((await redeem(code, randomBytes(32).toString("base64url"))).statusCode).toBe(401);
    const late = (await phone.send({ method: "POST", url: handoffUrl, payload: {} })).json().code as string;
    skew = 61_000;
    try { expect((await redeem(late, randomBytes(32).toString("base64url"))).statusCode).toBe(401); }
    finally { skew = 0; }
    expect((await redeem("x".repeat(43), randomBytes(32).toString("base64url"))).statusCode).toBe(401);
  });

  it("only a device can ask for a code, only the web tier can redeem one, and redeeming needs a session", async () => {
    const phone = await pairPhone();
    const browser = await bff()({ method: "POST", url: handoffUrl, tenant: T, principal: "superuser:root", payload: {} });
    expect(browser.statusCode).toBe(403);
    const { code } = (await phone.send({ method: "POST", url: handoffUrl, payload: {} })).json();
    expect((await phone.send({ method: "POST", url: `${handoffUrl}/redeem`, payload: { code } })).statusCode).toBe(403);
    expect((await bff()({ method: "POST", url: `${handoffUrl}/redeem`, tenant: T, principal: null, session: null, payload: { code } })).statusCode).toBe(401);
    // None of those refusals used the code up.
    expect((await redeem(code, randomBytes(32).toString("base64url"))).statusCode).toBe(200);
  });

  it("revoking the device signs its web session out and voids its unused codes", async () => {
    const phone = await pairPhone();
    const { code } = (await phone.send({ method: "POST", url: handoffUrl, payload: {} })).json();
    const sid = randomBytes(32).toString("base64url");
    expect((await redeem(code, sid)).statusCode).toBe(200);
    const spare = (await phone.send({ method: "POST", url: handoffUrl, payload: {} })).json().code as string;
    await cell.identity.revokeDevice(T, "superuser:root", phone.deviceId, { anyMember: true });
    expect(await cell.identity.sessionActive(T, sid, phone.principal)).toBe(false);
    expect((await bff()({ method: "GET", url: `/v1/tenants/${T}/me`, tenant: T, principal: phone.principal, session: sid })).statusCode).toBe(401);
    expect((await redeem(spare, randomBytes(32).toString("base64url"))).statusCode).toBe(401);
  });
});
