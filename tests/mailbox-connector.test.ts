/**
 * The approved mailbox connector (docs/Mobile-Web-Parity-Plan.md, open work: an approved mailbox
 * connector, no silent SMS scraping). An administrator who can capture into the book approves one
 * IMAP mailbox and the senders Q-Kuber may read; Q-Kuber opens the folder read-only, reads only those
 * senders' new mail, and turns each completed bank or UPI alert into a provisional email capture.
 * The end-to-end cases run the real IMAP client against an IMAP server in the test process.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
// @ts-expect-error the test IMAP server ships no types
import hoodiecrow from "hoodiecrow-imap";
import { buildServer, type Cell } from "@kuber/core";
import { extractPaymentAlert, alertText } from "@kuber/channels";
import { identityStream } from "@kuber/identity";
import { MailboxSettingsInput, senderAllowed, type IntegrationsView } from "@kuber/contracts/integrations";
import { MailboxConnector, imapOpener, indianDate, type MailboxOpener } from "../apps/core/src/mailbox.ts";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell, type SignedRequest } from "./helpers.ts";

// ---------------------------------------------------------------- the alert rules, pure
describe("mailbox connector: reading a bank or UPI alert", () => {
  it("finds the movement by its currency amount, not the first number in the email", () => {
    expect(extractPaymentAlert("Alert : Update on your HDFC Bank A/c", "Dear Customer,\nRs.450.00 has been debited from account **1234 to VPA plumber@okicici on 10-11-26. Your UPI transaction reference number is 431234567890.\nIf you did not authorize this transaction, call 18002586161."))
      .toEqual({ direction: "out", amount: "450.00", counterparty: "plumber@okicici", sentence: "Rs.450.00 has been debited from account **1234 to VPA plumber@okicici on 10-11-26" });
    expect(extractPaymentAlert("Transaction alert", "Your A/c XX1234 is debited for INR 25,000.00 on 05-Nov-26 towards Sharma Estates. Avl Bal INR 1,20,000.00"))
      .toMatchObject({ direction: "out", amount: "25000.00", counterparty: "Sharma Estates" });
    expect(extractPaymentAlert("Credit alert", "Dear Customer, your account XX9876 has been credited with ₹2,500 from Acme Traders on 12-11-2026."))
      .toMatchObject({ direction: "in", amount: "2500", counterparty: "Acme Traders" });
    // NEFT out: "debited from your account and credited to the beneficiary" is money out.
    expect(extractPaymentAlert("NEFT", "Rs 5,000 debited from A/c XX1234 and credited to beneficiary Ravi Kumar via NEFT. Ref 998877.")).toMatchObject({ direction: "out", amount: "5000", counterparty: "Ravi Kumar" });
    expect(extractPaymentAlert("Card", "You have spent Rs.1,299.00 on your Credit Card XX4321 at AMAZON PAY INDIA on 11/11/2026.")).toMatchObject({ direction: "out", amount: "1299.00", counterparty: "AMAZON PAY INDIA" });
  });

  it("reads HTML alerts (rupee entities, tables) as text", () => {
    const html = "<html><style>p{color:red}</style><body><table><tr><td>Dear Customer,</td></tr><tr><td>&#8377;&nbsp;800.00 has been debited from your account to VPA tea.stall@paytm on 13-11-26.</td></tr></table></body></html>";
    expect(alertText(html)).toContain("₹ 800.00 has been debited");
    expect(extractPaymentAlert("UPI", html)).toMatchObject({ direction: "out", amount: "800.00", counterparty: "tea.stall@paytm" });
  });

  it("captures nothing that is not a completed movement", () => {
    for (const [subject, body] of [
      ["Your OTP", "OTP 482913 for a transaction of Rs 4,999 at FLIPKART. Do not share it."],
      ["Transaction declined", "Your transaction of Rs. 2,000 at STORE was declined due to insufficient balance."],
      ["UPI payment failed", "Your payment of Rs 300 to x@ybl failed. Any amount debited will be refunded."],
      ["Upcoming debit", "Rs 1,500 will be debited from your account on 20-11-26 towards your SIP mandate."],
      ["Card statement", "Total amount due Rs 12,345.00. Minimum amount due Rs 617.00. Due date 25-11-26."],
      ["Collect request", "Sharma has sent a collect request of Rs 900. Approve in your UPI app."],
      ["Hello", "Thanks for banking with us. Your account number is 1234567890."],
    ]) expect(extractPaymentAlert(subject!, body!), subject).toBeNull();
  });

  it("matches senders exactly: an address, or anyone at a domain but not a look-alike", () => {
    const s = ["alerts@hdfcbank.net", "@icicibank.com"];
    expect(senderAllowed("Alerts@HDFCBank.net", s)).toBe(true);
    expect(senderAllowed("credit_cards@icicibank.com", s)).toBe(true);
    expect(senderAllowed("alerts@hdfcbank.net.evil.example", s)).toBe(false);
    expect(senderAllowed("x@mail.icicibank.com", s)).toBe(false);
    expect(senderAllowed("news@hdfcbank.net", s)).toBe(false);
    expect(senderAllowed(null, s)).toBe(false);
    expect(MailboxSettingsInput.safeParse({ provider: "imap", host: "imap.gmail.com", port: 993, security: "tls", username: "a@b.in", folder: "INBOX", bookId: "main", senders: [], enabled: true }).success).toBe(false);
    expect(MailboxSettingsInput.safeParse({ provider: "imap", host: "imap.gmail.com", port: 993, security: "tls", username: "a@b.in", folder: "INBOX", bookId: "main", senders: ["not a sender"], enabled: true }).success).toBe(false);
    expect(indianDate(new Date("2026-11-12T20:00:00Z"))).toBe("2026-11-13");
  });
});

// ---------------------------------------------------------------- end to end
const T = "mailbox-test", B = "main";
const P = { root: "superuser:root", approver: "superuser:priya", admin: "admin:asha", staff: "staff:sam" };
const PASSWORD = "app-password-abcd-efgh-1234";
const PORT = 14000 + Math.floor(Math.random() * 1000);
let cell: Cell, stop: () => Promise<void>, app: FastifyInstance, send: ReturnType<typeof signedInject>;
let imap: { listen: (p: number, cb: () => void) => void; close: (cb?: () => void) => void; appendMessage: (box: string, flags: string[], date: string, raw: string) => void;
  getMailbox: (p: string) => { messages: { flags: string[] }[] } };
const opened: { folder: string; host: string }[] = [];
// The settings name a public host (the endpoint rules apply as in production); the test opener connects it to the local server.
const opener: MailboxOpener = (m, o) => { opened.push({ folder: m.folder, host: m.host }); return imapOpener({ ...m, host: "127.0.0.1", port: PORT, security: "starttls" }, { ...o, allowPrivate: true }); };
let now = new Date("2026-11-13T06:00:00Z");

const mail = (from: string, subject: string, body: string, date: string, id: string) =>
  `From: ${from}\r\nTo: finance@acme.in\r\nSubject: ${subject}\r\nDate: ${date}\r\nMessage-ID: <${id}@test>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`;
const settings = { provider: "imap", host: "imap.acme.example", port: 993, security: "tls", username: "finance@acme.in", password: PASSWORD, folder: "INBOX", bookId: B,
  senders: ["alerts@hdfcbank.net", "@icicibank.com"], enabled: true };
const as = (principal: string, method: SignedRequest["method"], url: string, payload?: unknown, stepUpAt?: number) =>
  send({ method, url: `/v1/tenants/${T}${url}`, tenant: T, principal, payload, stepUpAt });

beforeAll(async () => {
  imap = hoodiecrow({ plugins: ["ID", "UIDPLUS", "ENABLE", "SPECIAL-USE"], users: { "finance@acme.in": { password: PASSWORD } }, storage: { INBOX: { messages: [
    { raw: mail("HDFC Bank <alerts@hdfcbank.net>", "Debit alert", "Dear Customer,\nRs.450.00 has been debited from account **1234 to VPA plumber@okicici on 13-11-26. UPI ref 431234567890.", "Fri, 13 Nov 2026 09:00:00 +0530", "a1"), internaldate: "13-Nov-2026 09:00:00 +0530" },
    { raw: mail("Shop <news@shop.example>", "Big sale", "Paid Rs 999 for nothing. Buy now!", "Fri, 13 Nov 2026 09:05:00 +0530", "n1"), internaldate: "13-Nov-2026 09:05:00 +0530" },
    { raw: mail("Fake <alerts@hdfcbank.net.evil.example>", "Debit alert", "Rs.9,999.00 has been debited from account **1234 to VPA thief@ybl.", "Fri, 13 Nov 2026 09:10:00 +0530", "f1"), internaldate: "13-Nov-2026 09:10:00 +0530" },
    { raw: mail("ICICI Bank <otp@icicibank.com>", "Your OTP", "OTP 482913 for a transaction of Rs 4,999. Do not share it.", "Fri, 13 Nov 2026 09:20:00 +0530", "o1"), internaldate: "13-Nov-2026 09:20:00 +0530" },
    { raw: mail("Old <alerts@hdfcbank.net>", "Debit alert", "Rs.70.00 has been debited from account **1234 to VPA old@okicici.", "Mon, 12 Oct 2026 09:00:00 +0530", "old"), internaldate: "12-Oct-2026 09:00:00 +0530" },
  ] } } });
  await new Promise<void>((r) => imap.listen(PORT, r));
  ({ cell, stop } = await startCell({ value: "2026-11-13" }));
  await enrol(cell, T, [P.root, P.approver, P.admin, P.staff]);
  await cell.gl.openBook(T, B, T, "individual", P.root);
  await cell.settle();
  app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET }, mailboxOpener: opener, mailboxPollMinutes: 0, integrationResolve: async () => ["203.0.113.10"],
    mailbox: new MailboxConnector(cell, { open: opener, allowPrivate: () => false, now: () => now, resolve: async () => ["203.0.113.10"] }) });
  send = signedInject(app);
});
afterAll(async () => { await app?.close(); await stop?.(); imap.close(); });

const emailSignals = () => cell.store.tenantTx(T, (tx) => tx<{ channel: string; accepted: number; parser: string; uploaded_by: string }[]>`
  SELECT channel, accepted, parser, uploaded_by FROM channels.signals WHERE tenant_id = ${T} AND channel = 'email' ORDER BY created_at`);

describe("mailbox connector: approval", () => {
  it("is settings.manage with a fresh step-up, needs the app password, refuses a private server and an unknown book", async () => {
    expect((await as(P.staff, "PUT", "/settings/integrations/mailbox", { settings }, Date.now())).statusCode).toBe(403);
    expect((await as(P.approver, "PUT", "/settings/integrations/mailbox", { settings })).json().error).toBe("step_up_required");
    const { password: _, ...noPassword } = settings;
    expect((await as(P.approver, "PUT", "/settings/integrations/mailbox", { settings: noPassword }, Date.now())).json().error).toBe("key_required");
    expect((await as(P.approver, "PUT", "/settings/integrations/mailbox", { settings: { ...settings, host: "10.0.0.5" } }, Date.now())).json().error).toBe("bad_endpoint");
    expect((await as(P.approver, "PUT", "/settings/integrations/mailbox", { settings: { ...settings, bookId: "nope" } }, Date.now())).json().error).toBe("no_book");
  });

  it("an administrator who cannot capture into the book cannot approve it (captures are made as the approver)", async () => {
    const r = await as(P.admin, "PUT", "/settings/integrations/mailbox", { settings }, Date.now());
    expect(r.statusCode).toBe(403);
    expect(r.json().message).toMatch(/capture into book "main"/);
  });

  it("stores the settings with the password sealed and write-only, and audits without it", async () => {
    const r = await as(P.approver, "PUT", "/settings/integrations/mailbox", { settings, expectedVersion: 0 }, Date.now());
    expect(r.statusCode).toBe(200);
    const v = r.json() as IntegrationsView;
    expect(v.mailbox).toMatchObject({ provider: "imap", hasSecret: true, secretHint: "…1234", updatedBy: P.approver,
      config: { host: "imap.acme.example", port: 993, security: "tls", folder: "INBOX", bookId: B, senders: ["alerts@hdfcbank.net", "@icicibank.com"], enabled: true },
      status: { lastRunAt: null, totalCaptured: 0 } });
    expect(JSON.stringify(v)).not.toContain(PASSWORD);
    const [row] = await cell.store.tenantTx(T, (tx) => tx<{ config: string; secret: string }[]>`SELECT config, secret FROM identity.integrations WHERE tenant_id = ${T} AND kind = 'mailbox'`);
    expect(row!.secret).not.toContain(PASSWORD);
    expect(row!.config).not.toContain("hdfcbank");
    const events = await cell.store.readStream(T, identityStream(T));
    const changed = events.filter((e) => e.type === "IntegrationChanged" && (e.data as { kind: string }).kind === "mailbox");
    expect(changed).toHaveLength(1);
    expect(JSON.stringify(changed)).not.toContain(PASSWORD);
    // Pointing the stored password at another account needs it again.
    expect((await as(P.approver, "PUT", "/settings/integrations/mailbox", { settings: { ...noPw(), username: "other@acme.in" }, expectedVersion: 1 }, Date.now())).json().error).toBe("key_required");
  });
});
const noPw = () => { const { password: _, ...rest } = settings; return rest; };

describe("mailbox connector: reading", () => {
  it("checks the connection read-only and counts the approved senders' recent mail without reading it", async () => {
    const r = await as(P.approver, "POST", "/settings/integrations/mailbox/test");
    expect(r.json()).toMatchObject({ ok: true });
    expect(r.json().detail).toMatch(/opened "INBOX" read-only\. \d+ messages? from the approved senders/);
    expect(await emailSignals()).toHaveLength(0);
  });

  it("captures only completed alerts from approved senders, provisionally, as the approver; leaves the mailbox untouched", async () => {
    const r = await as(P.approver, "POST", "/settings/integrations/mailbox/run");
    expect(r.statusCode).toBe(200);
    // The newsletter is never fetched (not an approved sender); the look-alike and the OTP are read and skipped; the October alert is older than the 7-day window.
    expect(r.json()).toMatchObject({ ok: true, read: 3, captured: 1, duplicates: 0, skipped: 2 });
    expect(r.json().status).toMatchObject({ ok: true, captured: 1, totalCaptured: 1 });
    const sigs = await emailSignals();
    expect(sigs).toEqual([{ channel: "email", accepted: 1, parser: "email-alert/1", uploaded_by: P.approver }]);
    // EXAMINE: nothing was marked read.
    for (const m of imap.getMailbox("INBOX").messages) expect(m.flags).not.toContain("\\Seen");
  });

  it("reads only newer mail next time; the same email is never captured twice", async () => {
    const again = await as(P.approver, "POST", "/settings/integrations/mailbox/run");
    expect(again.json()).toMatchObject({ ok: true, read: 0, captured: 0, detail: "No new mail from the approved senders." });
    imap.appendMessage("INBOX", [], "14-Nov-2026 10:00:00 +0530",
      mail("ICICI Bank <credit_cards@icicibank.com>", "Credit", "Dear Customer, your account XX9876 has been credited with Rs 2,500.00 from Acme Traders on 14-11-2026.", "Sat, 14 Nov 2026 10:00:00 +0530", "c1"));
    now = new Date("2026-11-14T06:00:00Z");
    const next = await as(P.approver, "POST", "/settings/integrations/mailbox/run");
    expect(next.json()).toMatchObject({ ok: true, read: 1, captured: 1 });
    expect(next.json().status.totalCaptured).toBe(2);
    expect(await emailSignals()).toHaveLength(2);
  });

  it("the timer's run covers every approved workspace; a paused connector reads nothing", async () => {
    const connector = new MailboxConnector(cell, { open: opener, allowPrivate: () => false, now: () => now, resolve: async () => ["203.0.113.10"] });
    const all = await connector.runAll();
    expect(all.find((x) => x.tenant === T)?.run).toMatchObject({ ok: true, read: 0 });
    await as(P.approver, "PUT", "/settings/integrations/mailbox", { settings: { ...noPw(), enabled: false }, expectedVersion: 1 }, Date.now());
    expect((await as(P.approver, "POST", "/settings/integrations/mailbox/run")).json().error).toBe("paused");
    expect(await connector.run(T)).toBeNull();
    await as(P.approver, "PUT", "/settings/integrations/mailbox", { settings: { ...noPw(), enabled: true }, expectedVersion: 2 }, Date.now());
  });

  it("a wrong password is reported in Q-Kuber's own words and recorded", async () => {
    const bad = new MailboxConnector(cell, { open: (m, o) => opener({ ...m, password: "wrong-password" }, o), allowPrivate: () => false, now: () => now, resolve: async () => ["203.0.113.10"] });
    const r = await bad.check(T);
    expect(r).toEqual({ ok: false, detail: "The mailbox refused the login. Check the account and the app password (most providers need an app password, not the normal one)." });
  });

  it("stops when the approver can no longer capture into the book", async () => {
    await cell.identity.revoke(T, P.root, P.approver);
    const r = await new MailboxConnector(cell, { open: opener, allowPrivate: () => false, now: () => now, resolve: async () => ["203.0.113.10"] }).run(T);
    expect(r).toMatchObject({ ok: false, captured: 0 });
    expect(r!.detail).toMatch(/can no longer capture/);
    const status = (await as(P.root, "GET", "/settings/integrations")).json() as IntegrationsView;
    expect(status.mailbox?.status).toMatchObject({ ok: false, totalCaptured: 2 });
  });

  it("removal overwrites the sealed values; nothing is read afterwards", async () => {
    const v = (await as(P.root, "POST", "/settings/integrations/mailbox/remove", {}, Date.now())).json() as IntegrationsView;
    expect(v.mailbox).toBeNull();
    expect(await cell.mailboxTenants()).not.toContain(T);
    expect(opened.every((o) => o.host === "imap.acme.example")).toBe(true);
  });
});
