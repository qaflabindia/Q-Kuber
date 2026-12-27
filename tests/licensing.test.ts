/**
 * Licensing and administration (ORG-03, ORG-04, ORG-06): signed licence keys and the licence
 * lifecycle, the platform operator console, and workspace tool switches.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Cell } from "@kuber/core";
import { buildServer } from "@kuber/core";
import { createGovernance } from "../apps/core/src/copilot/governance/index.ts";
import { licenceDaysLeft, licenceState, seatPressure } from "@kuber/contracts";
import { decodeLicenceKey, generateLicenceKeyPair, issueLicenceKey, parsePublicKey, verifyLicenceKey } from "@kuber/identity";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell } from "./helpers.ts";

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const vendor = generateLicenceKeyPair();
const stranger = generateLicenceKeyPair();
const issue = (tenant: string, o: { seats?: number | null; until?: string | null; grace?: number; issuedAt?: string; signer?: typeof vendor } = {}) =>
  issueLicenceKey((o.signer ?? vendor).privateKeyPem, { tenant, seats: o.seats === undefined ? 5 : o.seats, plan: "standard", validUntil: o.until === undefined ? day(365) : o.until,
    graceDays: o.grace ?? 14, issuer: "Q-Kuber test", ...(o.issuedAt ? { issuedAt: o.issuedAt } : {}) });

describe("licence lifecycle (pure)", () => {
  it("states follow the end date and the renewal window", () => {
    const today = "2026-11-14";
    expect(licenceState({ seats: null, validUntil: null, source: null }, today)).toBe("none");
    expect(licenceState({ seats: 5, validUntil: null, source: "operator" }, today)).toBe("active");
    expect(licenceState({ seats: 5, validUntil: "2027-03-31", source: "key" }, today)).toBe("active");
    expect(licenceState({ seats: 5, validUntil: "2026-12-10", source: "key" }, today)).toBe("expiring");
    expect(licenceState({ seats: 5, validUntil: "2026-11-10", graceDays: 14, source: "key" }, today)).toBe("grace");
    expect(licenceState({ seats: 5, validUntil: "2026-10-01", graceDays: 14, source: "key" }, today)).toBe("expired");
    expect(licenceDaysLeft({ validUntil: "2026-11-24" }, today)).toBe(10);
  });

  it("seat pressure warns at 90% and when full", () => {
    expect(seatPressure({ seats: 10, used: 5, reserved: 0, plan: null, validUntil: null })).toBe("ok");
    expect(seatPressure({ seats: 10, used: 8, reserved: 1, plan: null, validUntil: null })).toBe("high");
    expect(seatPressure({ seats: 10, used: 9, reserved: 1, plan: null, validUntil: null })).toBe("full");
    expect(seatPressure({ seats: null, used: 90, reserved: 0, plan: null, validUntil: null })).toBe("ok");
  });

  it("a key verifies only against the provider's public key, and any edit breaks it", () => {
    const key = issue("acme");
    expect(verifyLicenceKey(key, [parsePublicKey(vendor.publicKey)])).toMatchObject({ tenant: "acme", seats: 5, plan: "standard", graceDays: 14 });
    expect(() => verifyLicenceKey(key, [parsePublicKey(stranger.publicKey)])).toThrow(/does not trust/);
    expect(() => verifyLicenceKey(key, [])).toThrow(/trusts no licence signing key/);
    const [prefix, body, sig] = [key.slice(0, 12), key.slice(12).split(".")[0]!, key.split(".").at(-1)!];
    const raised = Buffer.from(JSON.stringify({ ...decodeLicenceKey(key), seats: 500 })).toString("base64url");
    expect(body).not.toBe(raised);
    expect(() => verifyLicenceKey(`${prefix}${raised}.${sig}`, [parsePublicKey(vendor.publicKey)])).toThrow(/signature does not match/);
    expect(() => decodeLicenceKey("not a key")).toThrow(/not a Q-Kuber licence key/);
  });
});

let cell: Cell, stop: () => Promise<void>, app: FastifyInstance, send: ReturnType<typeof signedInject>;
const OPS = "platform-ops";
beforeAll(async () => {
  ({ cell, stop } = await startCell({ value: "2026-11-14" }, {
    identity: { licencePublicKeys: [parsePublicKey(vendor.publicKey)] },
    platformOperators: [{ tenant: OPS, principal: "admin:pat" }],
  }));
  app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET } });
  send = signedInject(app);
  await enrol(cell, OPS, ["admin:pat", "admin:quinn"]);
}, 120_000);
afterAll(async () => { await app.close(); await stop(); });

describe("signed licence keys (ORG-03)", () => {
  const T = "key-test";
  beforeAll(async () => { await enrol(cell, T, ["superuser:root", "admin:ada", "staff:one", "system_owner:sam"]); });

  it("a workspace admin applies a provider-signed key; the licence records where it came from", async () => {
    const key = issue(T, { seats: 6 });
    const peek = await send({ method: "POST", url: `/v1/tenants/${T}/licence/key/inspect`, tenant: T, principal: "admin:ada", payload: { key } });
    expect(peek.json()).toMatchObject({ verified: true, problem: null, licence: { seats: 6, tenant: T } });
    const r = await send({ method: "POST", url: `/v1/tenants/${T}/licence/key`, tenant: T, principal: "admin:ada", payload: { key } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ seats: 6, plan: "standard", source: "key", graceDays: 14, used: 4 });
    const h = await send({ method: "GET", url: `/v1/tenants/${T}/licence/history`, tenant: T, principal: "superuser:root" });
    expect(h.json().history[0]).toMatchObject({ seats: 6, source: "key", by: "admin:ada" });
  });

  it("staff cannot apply a key; a key for another workspace, a forged or an older key is refused", async () => {
    const staff = await send({ method: "POST", url: `/v1/tenants/${T}/licence/key`, tenant: T, principal: "staff:one", payload: { key: issue(T) } });
    expect(staff.statusCode).toBe(403);
    await expect(cell.identity.applyLicenceKey(T, "admin:ada", issue("someone-else"))).rejects.toMatchObject({ code: "licence_other_workspace" });
    await expect(cell.identity.applyLicenceKey(T, "admin:ada", issue(T, { signer: stranger }))).rejects.toMatchObject({ code: "licence_key_untrusted" });
    const old = issue(T, { seats: 50, issuedAt: new Date(Date.now() - 86_400_000).toISOString() });
    await expect(cell.identity.applyLicenceKey(T, "admin:ada", old)).rejects.toMatchObject({ code: "licence_key_stale", statusCode: 409 });
    expect((await cell.identity.licence(T)).seats).toBe(6);
  });

  it("a key whose renewal window has closed is refused; one inside it applies and still takes new seats", async () => {
    await expect(cell.identity.applyLicenceKey(T, "admin:ada", issue(T, { until: day(-30), grace: 7 }))).rejects.toMatchObject({ code: "licence_key_expired" });
    const l = await cell.identity.applyLicenceKey(T, "admin:ada", issue(T, { seats: 8, until: day(-3), grace: 14 }));
    expect(licenceState(l, day(0))).toBe("grace");
    await expect(cell.identity.invite(T, "superuser:root", { role: "staff", displayName: "Grace Hire" })).resolves.toMatchObject({ role: "staff" });
  });

  it("after the renewal window no new seat is taken, but existing members keep working", async () => {
    await cell.identity.setLicence(T, "operator:test", { seats: 8, validUntil: day(-20), graceDays: 7 });
    await expect(cell.identity.invite(T, "superuser:root", { role: "staff", displayName: "Too Late" })).rejects.toMatchObject({ code: "licence_expired", statusCode: 402 });
    await expect(cell.identity.authorize(T, "staff:one", "read", { allBooks: true })).resolves.toBeTruthy();
  });
});

describe("platform operator console (ORG-04)", () => {
  const A = "customer-a";
  beforeAll(async () => { await enrol(cell, A, ["superuser:owner-a", "staff:a1"]); });

  it("lists every workspace with its licence and seat use, for a bound operator only", async () => {
    const me = await send({ method: "GET", url: `/v1/tenants/${OPS}/me`, tenant: OPS, principal: "admin:pat" });
    expect(me.json().platformOperator).toBe(true);
    const r = await send({ method: "GET", url: `/v1/tenants/${OPS}/platform/workspaces`, tenant: OPS, principal: "admin:pat" });
    expect(r.statusCode).toBe(200);
    expect(r.json().workspaces.find((w: { tenant: string }) => w.tenant === A)).toMatchObject({ members: 2, licence: { used: 2 } });
    const other = await send({ method: "GET", url: `/v1/tenants/${OPS}/platform/workspaces`, tenant: OPS, principal: "admin:quinn" });
    expect(other.statusCode).toBe(403);
    const customer = await send({ method: "GET", url: `/v1/tenants/${A}/platform/workspaces`, tenant: A, principal: "superuser:owner-a" });
    expect(customer.statusCode).toBe(403);
  });

  it("sets another workspace's licence with a fresh passkey and a reason; never its own", async () => {
    const payload = { seats: 12, plan: "growth", validUntil: day(200), graceDays: 10, reason: "Order 2026-118" };
    const stale = await send({ method: "PUT", url: `/v1/tenants/${OPS}/platform/workspaces/${A}/licence`, tenant: OPS, principal: "admin:pat", payload });
    expect(stale.json()).toMatchObject({ error: "step_up_required" });
    const ok = await send({ method: "PUT", url: `/v1/tenants/${OPS}/platform/workspaces/${A}/licence`, tenant: OPS, principal: "admin:pat", payload, stepUpAt: Date.now() });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ seats: 12, plan: "growth", graceDays: 10, source: "operator" });
    expect((await cell.identity.licenceHistory(A))[0]).toMatchObject({ operator: `${OPS}/admin:pat`, reason: "Order 2026-118", seats: 12 });
    const own = await send({ method: "PUT", url: `/v1/tenants/${OPS}/platform/workspaces/${OPS}/licence`, tenant: OPS, principal: "admin:pat", payload, stepUpAt: Date.now() });
    expect(own.json()).toMatchObject({ error: "own_workspace" });
    const missing = await send({ method: "PUT", url: `/v1/tenants/${OPS}/platform/workspaces/nobody-here/licence`, tenant: OPS, principal: "admin:pat", payload, stepUpAt: Date.now() });
    expect(missing.statusCode).toBe(404);
  });
});

describe("workspace tool switches (ORG-06)", () => {
  const W = "tools-test";
  beforeAll(async () => { await enrol(cell, W, ["superuser:root", "system_owner:sam", "admin:ada", "staff:one"]); });

  it("a System Owner switches a registered tool off with a reason; the agent can no longer use it here", async () => {
    const list = await send({ method: "GET", url: `/v1/tenants/${W}/settings/tools`, tenant: W, principal: "system_owner:sam" });
    expect(list.statusCode).toBe(200);
    expect(list.json().tools.find((t: { name: string }) => t.name === "kuber_balance")).toMatchObject({ workspaceDisabled: false, essential: false });
    const gov = createGovernance(cell);
    expect(await gov.authorizeTool("kuber_balance", { tenant: W, book: "main", onBehalfOf: "staff:one" })).toMatchObject({ ok: true });
    const noReason = await send({ method: "PUT", url: `/v1/tenants/${W}/settings/tools/kuber_balance`, tenant: W, principal: "system_owner:sam", payload: { disabled: true } });
    expect(noReason.json()).toMatchObject({ error: "reason_required" });
    const off = await send({ method: "PUT", url: `/v1/tenants/${W}/settings/tools/kuber_balance`, tenant: W, principal: "system_owner:sam", payload: { disabled: true, reason: "Use the dashboard" } });
    expect(off.statusCode).toBe(200);
    expect(await gov.authorizeTool("kuber_balance", { tenant: W, book: "main", onBehalfOf: "staff:one" })).toMatchObject({ ok: false, reason: expect.stringContaining("switched off") });
    expect(await gov.authorizeTool("kuber_balance", { tenant: OPS, book: "main", onBehalfOf: "admin:pat" })).not.toMatchObject({ reason: expect.stringContaining("switched off") });
    const events = await cell.store.readStream(W, `${W}/identity`);
    expect(events.filter((e) => e.type === "ToolSwitchChanged").at(-1)!.data).toMatchObject({ tool: "kuber_balance", disabled: true, reason: "Use the dashboard" });
    await send({ method: "PUT", url: `/v1/tenants/${W}/settings/tools/kuber_balance`, tenant: W, principal: "system_owner:sam", payload: { disabled: false } });
    expect(await gov.authorizeTool("kuber_balance", { tenant: W, book: "main", onBehalfOf: "staff:one" })).toMatchObject({ ok: true });
  });

  it("the agent's own loop tools, unregistered tools and non-System-Owners are refused", async () => {
    const essential = await send({ method: "PUT", url: `/v1/tenants/${W}/settings/tools/kuber_ask_user`, tenant: W, principal: "system_owner:sam", payload: { disabled: true, reason: "x" } });
    const unknown = await send({ method: "PUT", url: `/v1/tenants/${W}/settings/tools/kuber_nothing`, tenant: W, principal: "system_owner:sam", payload: { disabled: true, reason: "x" } });
    const admin = await send({ method: "PUT", url: `/v1/tenants/${W}/settings/tools/kuber_balance`, tenant: W, principal: "admin:ada", payload: { disabled: true, reason: "x" } });
    expect([essential.statusCode, unknown.statusCode, admin.statusCode]).toEqual([409, 404, 403]);
  });
});
