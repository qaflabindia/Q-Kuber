/**
 * Demo guest access: anyone may enter a workspace listed in KUBER_GUEST_WORKSPACES as its shared guest Superuser
 * (superuser:guest), with no passkey, and confirm sensitive steps without one (recorded as a guest confirmation, not
 * a signature). Any other workspace refuses it. The guest holds the Superuser's permissions except tenant coding, and
 * changes nobody's access: it cannot remove, change or recover members, revoke their passkeys, or hold a passkey.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { buildServer, type Cell } from "@kuber/core";
import { GUEST_PRINCIPAL, GUEST_STEP_UP_NOTE } from "@kuber/identity";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell } from "./helpers.ts";

const DEMO = "demo-guest", PRIVATE = "private-books", OWNER = "superuser:laksh";
let cell: Cell, stop: () => Promise<void>, send: ReturnType<typeof signedInject>;
const sid = () => randomBytes(32).toString("base64url");

beforeAll(async () => {
  ({ cell, stop } = await startCell({ value: "2026-11-29" }, { identity: { guestWorkspaces: [DEMO] } }));
  send = signedInject(buildServer(cell, { clock: () => "2026-11-29", auth: { secret: CORE_AUTH_SECRET } }));
  for (const t of [DEMO, PRIVATE]) {
    await enrol(cell, t, [OWNER]);
    await cell.gl.openBook(t, "main", t, "company", OWNER);
  }
});
afterAll(async () => { await stop(); });

describe("guest sign-in", () => {
  it("enters a listed demo workspace as the shared guest Superuser, created once, and refuses any other workspace", async () => {
    const r = await send({ method: "POST", url: `/v1/tenants/${DEMO}/identity/guest-signin`, tenant: DEMO, principal: null, payload: {}, session: sid() });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ principal: GUEST_PRINCIPAL, role: "superuser", displayName: "Guest", books: null });
    await cell.identity.guestSignIn(DEMO, sid());
    const added = (await cell.store.readStream(DEMO, `${DEMO}/identity`)).filter((e) => e.type === "MemberAdded" && (e.data as { principal: string }).principal === GUEST_PRINCIPAL);
    expect(added).toHaveLength(1);
    const no = await send({ method: "POST", url: `/v1/tenants/${PRIVATE}/identity/guest-signin`, tenant: PRIVATE, principal: null, payload: {}, session: sid() });
    expect(no.statusCode).toBe(403);
    expect(await cell.identity.member(PRIVATE, GUEST_PRINCIPAL)).toBeNull();
  });

  it("holds the Superuser's permissions, except tenant coding", async () => {
    const me = (await send({ method: "GET", url: `/v1/tenants/${DEMO}/me`, tenant: DEMO, principal: GUEST_PRINCIPAL })).json();
    expect(me.guest).toBe(true);
    expect(me.permissions).toEqual(expect.arrayContaining(["read", "plan.approve", "plan.approve.period", "settings.manage", "members.manage", "copilot", "agent.system"]));
    expect(me.permissions).not.toContain("code.manage");
    await expect(cell.identity.permit(DEMO, GUEST_PRINCIPAL, "code.manage")).rejects.toThrow(/demo guest/);
    await expect(cell.identity.permit(DEMO, GUEST_PRINCIPAL, "plan.approve", { book: "main" })).resolves.toBeUndefined();
    await expect(cell.identity.permit(DEMO, OWNER, "code.manage")).resolves.toBeUndefined();
  });
});

describe("guest confirmations", () => {
  it("confirms a step-up without a passkey, recorded as a guest confirmation, not a signature", async () => {
    const r = await send({ method: "POST", url: `/v1/tenants/${DEMO}/identity/stepup/verify`, tenant: DEMO, principal: GUEST_PRINCIPAL, payload: { dev: true } });
    expect(r.statusCode).toBe(200);
    const at = Date.now();
    expect(await cell.identity.devAttestation(DEMO, GUEST_PRINCIPAL, at)).toMatchObject({ kind: "dev-step-up", note: GUEST_STEP_UP_NOTE, principal: GUEST_PRINCIPAL });
    expect(await cell.identity.devAttestation(DEMO, GUEST_PRINCIPAL, undefined)).toBeNull();          // still needs a fresh step-up
  });

  it("gives nobody else that path: a real Superuser, or a superuser:guest of a private workspace, still needs a passkey", async () => {
    const at = Date.now();
    expect(await cell.identity.devAttestation(DEMO, OWNER, at)).toBeNull();
    await expect(cell.identity.devStepUp(DEMO, OWNER)).rejects.toThrow(/disabled/);
    await enrol(cell, PRIVATE, [GUEST_PRINCIPAL]);
    expect(await cell.identity.devAttestation(PRIVATE, GUEST_PRINCIPAL, at)).toBeNull();
    await expect(cell.identity.devStepUp(PRIVATE, GUEST_PRINCIPAL)).rejects.toThrow(/disabled/);
    const r = await send({ method: "POST", url: `/v1/tenants/${PRIVATE}/identity/stepup/verify`, tenant: PRIVATE, principal: GUEST_PRINCIPAL, payload: { dev: true } });
    expect(r.statusCode).toBe(403);
    await expect(cell.identity.permit(PRIVATE, GUEST_PRINCIPAL, "code.manage")).resolves.toBeUndefined();   // an ordinary Superuser there
  });
});

describe("the guest changes nobody's access", () => {
  it("cannot remove, change or recover members, nor revoke their passkeys", async () => {
    await expect(cell.identity.revoke(DEMO, GUEST_PRINCIPAL, OWNER)).rejects.toThrow(/demo guest account cannot remove members/);
    await expect(cell.identity.revoke(DEMO, GUEST_PRINCIPAL, GUEST_PRINCIPAL)).rejects.toThrow(/demo guest/);
    await expect(cell.identity.changeMember(DEMO, GUEST_PRINCIPAL, OWNER, { role: "staff" })).rejects.toThrow(/demo guest/);
    await expect(cell.identity.recover(DEMO, GUEST_PRINCIPAL, OWNER, { reason: "take over" })).rejects.toThrow(/demo guest/);
    const http = await send({ method: "POST", url: `/v1/tenants/${DEMO}/members/${encodeURIComponent(OWNER)}/revoke`, tenant: DEMO, principal: GUEST_PRINCIPAL, payload: {} });
    expect(http.statusCode).toBe(403);
    expect((await cell.identity.member(DEMO, OWNER))?.status).toBe("active");
  });

  it("cannot hold a passkey, nor be invited as, while it may invite other people", async () => {
    await expect(cell.identity.addPasskeyOptions(DEMO, GUEST_PRINCIPAL)).rejects.toThrow(/cannot hold a passkey/);
    await expect(cell.identity.invite(DEMO, OWNER, { role: "superuser", displayName: "Guest", principal: GUEST_PRINCIPAL })).rejects.toThrow(/shared guest account/);
    const inv = await cell.identity.invite(DEMO, GUEST_PRINCIPAL, { role: "staff", displayName: "Visitor Friend" });
    expect(inv).toBeTruthy();
  });

  it("comes back as a Superuser on its next sign-in even if someone changed it", async () => {
    await cell.identity.changeMember(DEMO, OWNER, GUEST_PRINCIPAL, { books: ["main"] });
    await cell.identity.revoke(DEMO, OWNER, GUEST_PRINCIPAL);
    expect(await cell.identity.member(DEMO, GUEST_PRINCIPAL)).toBeNull();
    expect(await cell.identity.guestSignIn(DEMO, sid())).toMatchObject({ principal: GUEST_PRINCIPAL, role: "superuser", books: null, status: "active" });
  });
});
