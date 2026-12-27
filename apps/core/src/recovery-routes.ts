/**
 * ORG-07: account reset by email, and the recovery email it goes to.
 *
 *   POST   /v1/tenants/:t/identity/recovery/request         sign-in page (no one signed in): { email } → 202,
 *                                                           the same answer whether or not it matched anyone;
 *                                                           the lookup and the email happen after the answer
 *   POST   /v1/tenants/:t/identity/recovery-email/confirm   the confirmation link (no one need be signed in): { code }
 *   GET    /v1/tenants/:t/me/recovery-email                 the signed-in member's own address and its state
 *   PUT    /v1/tenants/:t/me/recovery-email                 { email } → a confirmation link to it (fresh step-up)
 *   POST   /v1/tenants/:t/me/recovery-email/remove          take it off (fresh step-up)
 *
 * ORG-14 email-first self sign-up (only when the platform mail service is there; no one signed in):
 *
 *   POST   /v1/tenants/_/identity/signup/mode       { emailFirst }: whether sign-up starts with an emailed link
 *   POST   /v1/tenants/_/identity/signup/request    { email, name } → 202, the same answer whether or not the
 *                                                   address already has a workspace; only the email says
 *   POST   /v1/tenants/_/identity/signup/inspect    { code } → the name and address an opened link stands for
 *   POST   /v1/tenants/:t/me/same-firm              signed in, at setup: { legalName } → the name, if another
 *                                                   workspace of the same confirmed address already has that firm
 *
 * Emailed links carry their one-time code in the URL fragment, which browsers never send to a
 * server, so it stays out of access logs and Referer headers. Whenever a recovery code is redeemed
 * (by email or from the operator's `identity-cli recover`) the member's recovery address is told.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { IdentityError, maskEmail, normalizeEmail, RESET_TTL_MS, SIGNUP_TTL_MS } from "@kuber/identity";
import type { Cell } from "./cell.ts";
import { composeMail, type Mailer } from "./mailer.ts";
import type { MailerFor } from "./tenant-mail.ts";

type Who = (req: FastifyRequest, action: "self") => Promise<{ tenant: string; principal: string }>;
export interface RecoveryRouteDeps {
  who: Who;
  /** The tenant of a ceremony request (signed by the BFF, nobody signed in). */
  ceremony: (req: FastifyRequest) => string;
  /** When the BFF last saw this person pass a passkey step-up (claim `su`). */
  stepUpAt: (req: FastifyRequest) => number | undefined;
  /** ORG-09: the workspace's own mail service, else the platform's when its fallback is on; null: mail is off for that workspace. */
  mailerFor: MailerFor;
  /** Where emailed links point: the web app's origin, no trailing slash. */
  publicUrl: string;
  /** ORG-14: the platform's own mail service when self sign-up is email first; null: sign-up is direct. */
  signupMailer: Mailer | null;
}

const inflight = new WeakMap<FastifyInstance, Set<Promise<unknown>>>();
/** Wait for the reset emails a server is still sending (tests; graceful shutdown). */
export const settleRecoveryMail = async (app: FastifyInstance) => { await Promise.allSettled([...(inflight.get(app) ?? [])]); };

const NOT_SET_UP = "Email isn't set up for this workspace, so a reset link can't be sent. Ask another administrator of the workspace to restore your access; if you are its only administrator, the operator of this Q-Kuber server can (identity-cli recover). Once you are back in, set up email under Settings → Admin.";

export function registerRecoveryRoutes(app: FastifyInstance, cell: Cell, d: RecoveryRouteDeps) {
  const jobs = new Set<Promise<unknown>>();
  inflight.set(app, jobs);
  const later = (what: string, tenant: string, work: () => Promise<unknown>) => {
    // Mail servers often name the recipient in their errors: no address goes to the log.
    const p = work().catch((e) => console.error(JSON.stringify({ msg: `recovery email: ${what} failed`, tenant,
      error: (e instanceof Error ? e.message : String(e)).replace(/[^\s@<>"']+@[^\s@<>"',;]+/g, "[address]") })))
      .finally(() => jobs.delete(p));
    jobs.add(p);
  };
  const base = d.publicUrl.replace(/\/+$/, "");
  const link = (path: string, tenant: string, code: string) => `${base}${path}#workspace=${encodeURIComponent(tenant)}&code=${encodeURIComponent(code)}`;
  const send = async (tenant: string, to: string, subject: string, paragraphs: string[], l?: { url: string; label: string }, footer?: string) => {
    const mailer = await d.mailerFor(tenant);
    if (!mailer) throw new Error("no mail service for this workspace");
    await mailer.send(composeMail(to, subject, paragraphs, l, footer));
  };
  const mailOn = async (tenant: string) => !!(await d.mailerFor(tenant));
  const minutes = Math.round(RESET_TTL_MS / 60_000);

  // Whenever a recovery code is redeemed, the member's recovery address hears about it.
  cell.identity.onRecoveryCompleted((tenant, r) => later("reset notice", tenant, async () => {
    if (!(await mailOn(tenant))) return;
    const to = await cell.identity.emailRecovery.addressOf(tenant, r.principal);
    if (!to) return;
    const out = [r.revokedCredentials && `${r.revokedCredentials} earlier ${r.revokedCredentials === 1 ? "passkey was" : "passkeys were"} revoked`,
      r.revokedDevices && `${r.revokedDevices} paired ${r.revokedDevices === 1 ? "device was" : "devices were"} signed out`].filter(Boolean).join(" and ");
    await send(tenant, to, "Your Q-Kuber passkey was reset", [
      `A new passkey was just registered for your account in the Q-Kuber workspace "${tenant}"${r.channel === "email" ? " using a reset link sent to this address" : " with a recovery code from your administrator"}.`,
      ...(out ? [`${out[0]!.toUpperCase()}${out.slice(1)}.`] : []),
      "If this was you, there is nothing more to do. If it was not, tell your workspace administrator now: they can revoke the new passkey from Members & access.",
    ]);
  }));

  // ORG-14: someone registered themselves with an email; opening this link makes it their recovery address.
  cell.identity.onSignup((tenant, c) => later("sign-up confirmation", tenant, async () => {
    if (!(await mailOn(tenant))) return;
    await send(tenant, c.to, "Confirm your email for Q-Kuber", [
      `Welcome to Q-Kuber. Your workspace is "${tenant}".`,
      "Open the link below to confirm this address. After that you can use it to get back in if you lose your passkey. The link works once, for 24 hours.",
    ], { url: link("/signin/confirm-email", tenant, c.token), label: "Confirm this address" },
    "If you did not sign up for Q-Kuber, do not open the link: ignore this email.");
  }));

  // ORG-14 email first. The link is the only thing that says whether the address already has a workspace.
  const signupMinutes = Math.round(SIGNUP_TTL_MS / 60_000);
  const signupMail = async (mailer: Mailer, email: string, name: string) => {
    const r = await cell.identity.signups.request(email, name);
    if (!r) return;                                                     // this address has had its share for now
    const url = `${base}/signin/create#code=${encodeURIComponent(r.token)}`;
    const ignore = "If you did not ask for this, ignore this email: nothing is created.";
    // Nothing a stranger typed (the name) is put into the message.
    await mailer.send(r.known
      ? composeMail(r.to, "You already have a Q-Kuber workspace", [
        "Someone, probably you, asked to create a Q-Kuber account with this address. It already has a workspace.",
        `Sign in to it with your passkey: ${base}/signin`,
        `If you really run another firm and want a separate workspace for it, use the link below. It works once, for ${signupMinutes} minutes.`,
      ], { url, label: "Create another workspace" }, ignore)
      : composeMail(r.to, "Create your Q-Kuber workspace", [
        `Open the link below to create your passkey and your workspace. It works once, for ${signupMinutes} minutes.`,
      ], { url, label: "Create your workspace" }, ignore));
  };
  if (d.signupMailer) {
    // Links nobody opens are deleted too.
    const sweep = setInterval(() => later("sign-up sweep", "", () => cell.identity.signups.purgeExpired()), 10 * 60_000);
    sweep.unref();
    app.addHook("onClose", async () => clearInterval(sweep));
  }
  const emailFirstOnly = () => { if (!d.signupMailer) throw new IdentityError("signup_direct", "sign-up by emailed link is not set up here: create your account directly", 409); return d.signupMailer; };

  app.post<{ Params: { tenant: string } }>("/v1/tenants/:tenant/identity/signup/mode", async (req) => {
    d.ceremony(req);
    return { emailFirst: !!d.signupMailer };
  });

  app.post<{ Params: { tenant: string } }>("/v1/tenants/:tenant/identity/signup/request", async (req, reply) => {
    d.ceremony(req);
    const b = z.object({ email: z.string().min(3).max(320), name: z.string().trim().min(2).max(80) }).strict().parse(req.body);
    const mailer = emailFirstOnly();
    const email = normalizeEmail(b.email);
    if (!email) throw new IdentityError("bad_email", "enter one email address, like name@example.com");
    // Answer first, the same way for every address; whether it already has a workspace is looked up after.
    later("sign-up link", "", () => signupMail(mailer, email, b.name));
    return reply.code(202).send({ accepted: true, message: `Check your email. The link we sent works once, for ${signupMinutes} minutes.` });
  });

  app.post<{ Params: { tenant: string } }>("/v1/tenants/:tenant/identity/signup/inspect", async (req) => {
    d.ceremony(req);
    const b = z.object({ code: z.string().min(16).max(128) }).strict().parse(req.body);
    emailFirstOnly();
    return cell.identity.signups.inspect(b.code);
  });

  app.post<{ Params: { tenant: string } }>("/v1/tenants/:tenant/identity/recovery/request", async (req, reply) => {
    const tenant = d.ceremony(req);
    const b = z.object({ email: z.string().min(3).max(320) }).strict().parse(req.body);
    if (!(await mailOn(tenant))) return reply.code(503).send({ error: "email_not_configured", message: NOT_SET_UP });
    // Answer first, the same way every time; who (if anyone) the address belongs to is decided after.
    later("reset link", tenant, async () => {
      const r = await cell.identity.emailRecovery.requestReset(tenant, b.email);
      if (!r) return;
      await send(tenant, r.to, "Reset your Q-Kuber passkey", [
        `Someone asked to reset the passkey of ${r.displayName} in the Q-Kuber workspace "${tenant}".`,
        `If that was you, open the link below on the device you want to sign in with and create a new passkey. It works once, for ${minutes} minutes. Your other passkeys and paired devices stop working when you use it.`,
      ], { url: link("/signin/reset", tenant, r.token), label: "Create a new passkey" },
      "If you did not ask for this, ignore this email: nothing changes unless the link is used.");
    });
    return reply.code(202).send({ accepted: true, message: `If that address is the recovery email of someone in this workspace, a reset link is on its way. It works once, for ${minutes} minutes.` });
  });

  app.post<{ Params: { tenant: string } }>("/v1/tenants/:tenant/identity/recovery-email/confirm", async (req) => {
    const tenant = d.ceremony(req);
    const b = z.object({ code: z.string().min(16).max(128) }).strict().parse(req.body);
    const r = await cell.identity.emailRecovery.confirm(tenant, b.code);
    if (r.previous && await mailOn(tenant)) later("address change notice", tenant, () => send(tenant, r.previous!, "Your Q-Kuber recovery email changed", [
      `The recovery email of your account in the Q-Kuber workspace "${tenant}" is now ${maskEmail(r.email)}. Passkey reset links go there from now on, not to this address.`,
      "If you did not make this change, tell your workspace administrator now.",
    ]));
    return { principal: r.principal, email: maskEmail(r.email) };
  });

  app.post<{ Params: { tenant: string } }>("/v1/tenants/:tenant/me/same-firm", async (req) => {
    const { tenant, principal } = await d.who(req, "self");
    const b = z.object({ legalName: z.string().max(200) }).strict().parse(req.body);
    return { legalName: await cell.identity.sameFirm(tenant, principal, b.legalName) };
  });

  app.get<{ Params: { tenant: string } }>("/v1/tenants/:tenant/me/recovery-email", async (req) => {
    const { tenant, principal } = await d.who(req, "self");
    return { ...(await cell.identity.emailRecovery.status(tenant, principal)), mailConfigured: await mailOn(tenant) };
  });

  app.put<{ Params: { tenant: string } }>("/v1/tenants/:tenant/me/recovery-email", async (req, reply) => {
    const { tenant, principal } = await d.who(req, "self");
    const b = z.object({ email: z.string().min(3).max(320) }).strict().parse(req.body);
    if (!(await mailOn(tenant))) return reply.code(503).send({ error: "email_not_configured", message: "Email isn't set up for this workspace yet, so a confirmation link can't be sent. An administrator sets it up under Settings → Admin (Message service); then add your recovery email again." });
    const c = await cell.identity.emailRecovery.requestChange(tenant, principal, b.email, { stepUpAt: d.stepUpAt(req) });
    await send(tenant, c.to, "Confirm your Q-Kuber recovery email", [
      `Confirm that this address can reset the passkey of your account (${principal}) in the Q-Kuber workspace "${tenant}".`,
      "Until you open the link, resets go to your previous recovery email, if you had one. The link works once, for 24 hours.",
    ], { url: link("/signin/confirm-email", tenant, c.token), label: "Confirm this address" },
    "If you did not ask for this, ignore this email.");
    return { ...(await cell.identity.emailRecovery.status(tenant, principal)), mailConfigured: true };
  });

  app.post<{ Params: { tenant: string } }>("/v1/tenants/:tenant/me/recovery-email/remove", async (req) => {
    const { tenant, principal } = await d.who(req, "self");
    const removed = await cell.identity.emailRecovery.remove(tenant, principal, { stepUpAt: d.stepUpAt(req) });
    if (removed && await mailOn(tenant)) later("removal notice", tenant, () => send(tenant, removed, "Your Q-Kuber recovery email was removed", [
      `This address no longer receives passkey reset links for your account in the Q-Kuber workspace "${tenant}".`,
      "If you did not make this change, tell your workspace administrator now.",
    ]));
    return { ...(await cell.identity.emailRecovery.status(tenant, principal)), mailConfigured: await mailOn(tenant) };
  });
}
