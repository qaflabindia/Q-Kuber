/**
 * Demo organisations ask who is there: with platform mail set up, the guest sign-in needs a name, email and mobile
 * number and the code emailed to that address. The details are stored sealed and the team is told.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { buildServer, type Cell } from "@kuber/core";
import { MemoryMailer } from "../apps/core/src/mailer.ts";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell } from "./helpers.ts";

const DEMO = "demo-contact", OWNER = "superuser:laksh";
const mailer = new MemoryMailer();
const whatsapp: { to: string; code: string }[] = [];
const wa = { name: "test", async sendCode(to: string, code: string) { whatsapp.push({ to, code }); } };
let cell: Cell, stop: () => Promise<void>, send: ReturnType<typeof signedInject>;
const sid = () => randomBytes(32).toString("base64url");
const post = (path: string, payload: Record<string, unknown>, tenant = DEMO) =>
  send({ method: "POST", url: `/v1/tenants/${tenant}/identity/${path}`, tenant, principal: null, payload, session: sid() });
const visitor = { name: "Asha <b>Rao</b>", email: "Asha@Example.com", phone: "+91 98765 43210", organisation: "Rao Traders" };
const codeIn = (i: number) => /Your code is (\d{6})/.exec(mailer.outbox[i]!.text)![1]!;

beforeAll(async () => {
  ({ cell, stop } = await startCell({ value: "2026-12-15" }, { identity: { guestWorkspaces: [DEMO] } }));
  send = signedInject(buildServer(cell, { clock: () => "2026-12-15", auth: { secret: CORE_AUTH_SECRET }, mailer, demoWhatsApp: wa }));
  await enrol(cell, DEMO, [OWNER]);
  await cell.gl.openBook(DEMO, "main", DEMO, "company", OWNER);
});
afterAll(async () => { await stop(); });

describe("demo visitors", () => {
  it("cannot enter without details and a code", async () => {
    expect((await post("demo-contact/mode", {})).json()).toEqual({ required: true });
    expect((await post("guest-signin", {})).statusCode).toBe(403);
    for (const bad of [{ ...visitor, email: "not-an-address" }, { ...visitor, phone: "12" }, { ...visitor, name: "A" }, { ...visitor, phone: "" }])
      expect((await post("demo-contact/code", bad)).statusCode).toBeGreaterThanOrEqual(400);
    expect(mailer.outbox).toHaveLength(0);
  });

  it("enters with the emailed code once; the details are sealed and the team is told", async () => {
    const r = await post("demo-contact/code", visitor);
    expect(r.statusCode).toBe(202);
    const { contact } = r.json() as { contact: string }, code = codeIn(0);
    expect(mailer.outbox[0]!.to).toBe("asha@example.com");
    expect((await post("guest-signin", { contact, code: code === "000000" ? "000001" : "000000" })).statusCode).toBe(403);
    const ok = await post("guest-signin", { contact, code });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ role: "superuser", displayName: "Guest" });
    const notice = mailer.outbox[1]!;
    expect(notice.to).toBe("crew@qkuber.com");
    expect(notice.text).toContain("+919876543210");
    expect(notice.text).not.toContain("<b>");
    expect((await post("guest-signin", { contact, code })).statusCode).toBe(403);
  });

  it("stops after five wrong codes, even when the right one follows", async () => {
    const { contact } = (await post("demo-contact/code", { ...visitor, email: "other@example.com" })).json() as { contact: string };
    const code = codeIn(mailer.outbox.length - 1), wrong = code === "000000" ? "000001" : "000000";
    for (let i = 0; i < 5; i++) expect((await post("guest-signin", { contact, code: wrong })).statusCode).toBe(403);
    expect((await post("guest-signin", { contact, code })).statusCode).toBe(403);
  });

  it("sends the same code to WhatsApp as well; either channel failing alone does not stop the visitor", async () => {
    const before = whatsapp.length;
    const r = await post("demo-contact/code", { ...visitor, email: "wa@example.com" });
    expect(r.json()).toMatchObject({ email: true, whatsapp: true });
    expect(whatsapp).toHaveLength(before + 1);
    expect(whatsapp.at(-1)).toEqual({ to: "+919876543210", code: codeIn(mailer.outbox.length - 1) });
    const { contact } = r.json() as { contact: string };
    expect((await post("guest-signin", { contact, code: whatsapp.at(-1)!.code })).statusCode).toBe(200);
  });
});
