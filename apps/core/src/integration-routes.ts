/**
 * ORG-08 / ORG-09: the workspace's own model provider and message service (Settings → Admin).
 *
 *   GET  /v1/tenants/:t/settings/integrations              both settings (never a secret) and which service each uses now
 *   PUT  /v1/tenants/:t/settings/integrations/llm          { settings, expectedVersion }  fresh passkey step-up
 *   PUT  /v1/tenants/:t/settings/integrations/mail         { settings, expectedVersion }  fresh passkey step-up
 *   POST /v1/tenants/:t/settings/integrations/:kind/remove { expectedVersion }            fresh passkey step-up
 *   POST /v1/tenants/:t/settings/integrations/llm/test     lists the provider's models (no tokens, no book data)
 *   POST /v1/tenants/:t/settings/integrations/mail/test    { to? } a test email (default: the caller's recovery email)
 *   PUT  /v1/tenants/:t/settings/integrations/mailbox      { settings, expectedVersion }  fresh passkey step-up; the caller must be able to capture into the book
 *   POST /v1/tenants/:t/settings/integrations/mailbox/test logs in, opens the folder read-only, counts the approved senders' recent mail (reads none)
 *   POST /v1/tenants/:t/settings/integrations/mailbox/run  reads new mail from the approved senders now (the same run the timer makes)
 *   PUT  /v1/tenants/:t/settings/integrations/otp          { settings, expectedVersion }  fresh passkey step-up (MSG91 SMS OTP)
 *   POST /v1/tenants/:t/settings/integrations/otp/test     { mobile } sends a test code by SMS
 *   POST /v1/tenants/:t/settings/integrations/otp/verify   { mobile, code } checks the test code: proves the service end to end
 *
 * The view carries `llmReadiness`: whether the agent really answers with the model now, and if not
 * the one thing to fix (no provider, failed check, no processing approval, deployment switched off).
 *
 * All settings.manage. The checks are rate limited per workspace and recorded (IntegrationTested).
 */
import { lookup } from "node:dns/promises";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { isMetadataHost, isPrivateHost, type IntegrationsView } from "@kuber/contracts/integrations";
import type { Cell } from "./cell.ts";
import { composeMail } from "./mailer.ts";
import { probeLlm, resolveTenantLlm, type PlatformAiPolicy, type TenantModels } from "./tenant-ai.ts";
import { mailerFromSettings, type TenantMail } from "./tenant-mail.ts";
import type { MailboxConnector } from "./mailbox.ts";
import { OtpError, type TenantOtp } from "./tenant-otp.ts";

type Who = (req: FastifyRequest, action: "settings.manage", scope: { allBooks: true }) => Promise<{ tenant: string; principal: string }>;
export interface IntegrationRouteDeps {
  who: Who;
  stepUpAt: (req: FastifyRequest) => number | undefined;
  models: TenantModels;
  mail: TenantMail;
  mailbox: MailboxConnector;
  otp: TenantOtp;
  policy: PlatformAiPolicy;
  allowPrivate: () => boolean;
  fetch?: typeof fetch;
  /** DNS for the endpoint check (tests replace it). */
  resolve?: (host: string) => Promise<string[]>;
}

const TEST_LIMIT = { llm: 10, mail: 5, mailbox: 20, otp: 5, windowMs: 3600_000 };

export function registerIntegrationRoutes(app: FastifyInstance, cell: Cell, d: IntegrationRouteDeps) {
  const hits = new Map<string, number[]>();
  const allow = (key: string, limit: number) => {
    const now = Date.now(), h = (hits.get(key) ?? []).filter((t) => t > now - TEST_LIMIT.windowMs);
    if (h.length >= limit) return false;
    h.push(now); hits.set(key, h); return true;
  };
  const resolve = d.resolve ?? (async (host: string) => (await lookup(host, { all: true })).map((a) => a.address));
  /** The name must not resolve to a private address either (a public name pointing inside is the same as a private URL). */
  const publicHost = async (host: string): Promise<string | null> => {
    if (d.allowPrivate()) return isMetadataHost(host) ? "that address is a cloud metadata service" : null;
    let addrs: string[];
    try { addrs = await resolve(host); } catch { return `${host} could not be found`; }
    return addrs.some((a) => isPrivateHost(a) || isMetadataHost(a)) ? `${host} resolves to a private or local address, which Q-Kuber does not call` : null;
  };

  const view = async (tenant: string): Promise<IntegrationsView> => {
    const own = await cell.identity.integrations.get(tenant);
    const legacy = !own.llm ? await cell.identity.adminSettings(tenant) : null;
    const { mailbox, ...rest } = own;
    return {
      ...rest,
      mailbox: mailbox ? { ...mailbox, status: await d.mailbox.status(tenant) } : null,
      effective: { llm: await d.models.effective(tenant), mail: await d.mail.effective(tenant), otp: await d.otp.effective(tenant) },
      llmReadiness: await d.models.readiness(tenant, own.llm?.lastTest ?? null),
      platform: { llmFallback: d.policy.llmFallback, mailFallback: d.policy.mailFallback, llmAvailable: d.models.platformAvailable, mailAvailable: d.mail.platformAvailable,
        privateEndpoints: d.allowPrivate(), ...(legacy?.hasAnthropicApiKey ? { legacyAnthropicKey: true } : {}) },
    };
  };
  const Versioned = z.object({ settings: z.unknown(), expectedVersion: z.number().int().nonnegative().optional() }).strict();

  app.get<{ Params: { tenant: string } }>("/v1/tenants/:tenant/settings/integrations", async (req) => {
    const { tenant } = await d.who(req, "settings.manage", { allBooks: true });
    return view(tenant);
  });
  app.put<{ Params: { tenant: string } }>("/v1/tenants/:tenant/settings/integrations/llm", async (req) => {
    const { tenant, principal } = await d.who(req, "settings.manage", { allBooks: true });
    const b = Versioned.parse(req.body);
    await cell.identity.integrations.setLlm(tenant, principal, b.settings, { stepUpAt: d.stepUpAt(req), ...(b.expectedVersion !== undefined ? { expectedVersion: b.expectedVersion } : {}) });
    return view(tenant);
  });
  app.put<{ Params: { tenant: string } }>("/v1/tenants/:tenant/settings/integrations/mail", async (req) => {
    const { tenant, principal } = await d.who(req, "settings.manage", { allBooks: true });
    const b = Versioned.parse(req.body);
    await cell.identity.integrations.setMail(tenant, principal, b.settings, { stepUpAt: d.stepUpAt(req), ...(b.expectedVersion !== undefined ? { expectedVersion: b.expectedVersion } : {}) });
    return view(tenant);
  });
  app.put<{ Params: { tenant: string } }>("/v1/tenants/:tenant/settings/integrations/mailbox", async (req, reply) => {
    const { tenant, principal } = await d.who(req, "settings.manage", { allBooks: true });
    const b = Versioned.parse(req.body);
    // Captures are made as the approving administrator, so they must be able to capture into a book that exists.
    const book = z.object({ bookId: z.string().trim().min(1).max(64) }).passthrough().safeParse(b.settings);
    if (book.success) {
      if (!(await cell.gl.state(tenant, book.data.bookId)).exists) return reply.code(400).send({ error: "no_book", message: `There is no book "${book.data.bookId}" in this workspace.` });
      try { await cell.identity.permit(tenant, principal, "capture", { book: book.data.bookId }); }
      catch { return reply.code(403).send({ error: "forbidden", message: `Approving a mailbox needs someone who can both manage settings and capture into book "${book.data.bookId}" (usually a superuser), because Q-Kuber records its captures as the person who approved it.` }); }
    }
    await cell.identity.integrations.setMailbox(tenant, principal, b.settings, { stepUpAt: d.stepUpAt(req), ...(b.expectedVersion !== undefined ? { expectedVersion: b.expectedVersion } : {}) });
    return view(tenant);
  });
  app.post<{ Params: { tenant: string } }>("/v1/tenants/:tenant/settings/integrations/mailbox/test", async (req, reply) => {
    const { tenant, principal } = await d.who(req, "settings.manage", { allBooks: true });
    if (!(await cell.identity.integrations.resolveMailbox(tenant))) return reply.code(409).send({ error: "not_configured", message: "Save the mailbox settings first, then check them." });
    if (!allow(`${tenant}:mailbox`, TEST_LIMIT.mailbox)) return reply.code(429).send({ error: "rate_limited", message: "Too many mailbox checks in the last hour. Try again later." });
    const result = await d.mailbox.check(tenant);
    await cell.identity.integrations.recordTest(tenant, principal, "mailbox", result.ok, result.detail);
    return result;
  });
  app.post<{ Params: { tenant: string } }>("/v1/tenants/:tenant/settings/integrations/mailbox/run", async (req, reply) => {
    const { tenant } = await d.who(req, "settings.manage", { allBooks: true });
    const m = await cell.identity.integrations.resolveMailbox(tenant);
    if (!m) return reply.code(409).send({ error: "not_configured", message: "Save the mailbox settings first." });
    if (!m.enabled) return reply.code(409).send({ error: "paused", message: "The mailbox connector is paused. Switch it on to read mail." });
    if (!allow(`${tenant}:mailbox`, TEST_LIMIT.mailbox)) return reply.code(429).send({ error: "rate_limited", message: "Too many mailbox reads in the last hour. The connector also reads on its own schedule." });
    const run = await d.mailbox.run(tenant);
    if (!run) return reply.code(409).send({ error: "busy", message: "The mailbox is being read right now. Refresh in a moment." });
    return { ...run, status: await d.mailbox.status(tenant) };
  });
  app.post<{ Params: { tenant: string; kind: string } }>("/v1/tenants/:tenant/settings/integrations/:kind/remove", async (req) => {
    const { tenant, principal } = await d.who(req, "settings.manage", { allBooks: true });
    const kind = z.enum(["llm", "mail", "mailbox", "otp"]).parse(req.params.kind);
    const b = z.object({ expectedVersion: z.number().int().nonnegative().optional() }).strict().parse(req.body ?? {});
    await cell.identity.integrations.remove(tenant, principal, kind, { stepUpAt: d.stepUpAt(req), ...(b.expectedVersion !== undefined ? { expectedVersion: b.expectedVersion } : {}) });
    return view(tenant);
  });

  app.put<{ Params: { tenant: string } }>("/v1/tenants/:tenant/settings/integrations/otp", async (req) => {
    const { tenant, principal } = await d.who(req, "settings.manage", { allBooks: true });
    const b = Versioned.parse(req.body);
    await cell.identity.integrations.setOtp(tenant, principal, b.settings, { stepUpAt: d.stepUpAt(req), ...(b.expectedVersion !== undefined ? { expectedVersion: b.expectedVersion } : {}) });
    return view(tenant);
  });
  const Mobile = z.object({ mobile: z.string().trim().min(10).max(24) }).strict();
  app.post<{ Params: { tenant: string } }>("/v1/tenants/:tenant/settings/integrations/otp/test", async (req, reply) => {
    const { tenant, principal } = await d.who(req, "settings.manage", { allBooks: true });
    const b = Mobile.parse(req.body ?? {});
    if (!(await cell.identity.integrations.resolveOtp(tenant))) return reply.code(409).send({ error: "not_configured", message: "Save the OTP service first, then send a test code." });
    if (!allow(`${tenant}:otp`, TEST_LIMIT.otp)) return reply.code(429).send({ error: "rate_limited", message: "Too many test codes in the last hour. Try again later." });
    try {
      const sent = await d.otp.send(tenant, `test:${principal}`, b.mobile);
      return { ok: true, sent: true, mobile: sent.mobile, expiresAt: sent.expiresAt, detail: `A code is on its way to ${sent.mobile}. Enter it here to confirm the OTP service works.` };
    } catch (e) {
      if (!(e instanceof OtpError)) throw e;
      if (e.code === "refused") await cell.identity.integrations.recordTest(tenant, principal, "otp", false, e.message);
      return reply.code(e.code === "refused" ? 200 : 400).send({ ok: false, sent: false, error: e.code, detail: e.message, message: e.message });
    }
  });
  app.post<{ Params: { tenant: string } }>("/v1/tenants/:tenant/settings/integrations/otp/verify", async (req) => {
    const { tenant, principal } = await d.who(req, "settings.manage", { allBooks: true });
    const b = z.object({ mobile: z.string().trim().min(10).max(24), code: z.string().trim().regex(/^\d{4,8}$/, "the code from the SMS") }).strict().parse(req.body ?? {});
    const ok = d.otp.verify(tenant, `test:${principal}`, b.mobile, b.code);
    const detail = ok ? "Code confirmed: the OTP service sends codes and Q-Kuber checks them." : "That code is wrong or has expired. Send a new one.";
    await cell.identity.integrations.recordTest(tenant, principal, "otp", ok, detail);
    return { ok, detail };
  });

  app.post<{ Params: { tenant: string } }>("/v1/tenants/:tenant/settings/integrations/llm/test", async (req, reply) => {
    const { tenant, principal } = await d.who(req, "settings.manage", { allBooks: true });
    const r = await cell.identity.integrations.resolveLlm(tenant) ?? await resolveTenantLlm(cell, tenant);
    if (!r) return reply.code(409).send({ error: "not_configured", message: "Save a model provider first, then check it." });
    if (!allow(`${tenant}:llm`, TEST_LIMIT.llm)) return reply.code(429).send({ error: "rate_limited", message: "Too many checks in the last hour. Try again later." });
    const bad = await publicHost(new URL(r.baseUrl).hostname);
    const result = bad ? { ok: false, detail: bad } : await probeLlm(r, d.fetch);
    await cell.identity.integrations.recordTest(tenant, principal, "llm", result.ok, result.detail);
    return result;
  });

  app.post<{ Params: { tenant: string } }>("/v1/tenants/:tenant/settings/integrations/mail/test", async (req, reply) => {
    const { tenant, principal } = await d.who(req, "settings.manage", { allBooks: true });
    const b = z.object({ to: z.string().email().max(320).optional() }).strict().parse(req.body ?? {});
    const m = await cell.identity.integrations.resolveMail(tenant);
    if (!m) return reply.code(409).send({ error: "not_configured", message: "Save a message service first, then check it." });
    const to = b.to ?? await cell.identity.emailRecovery.addressOf(tenant, principal);
    if (!to) return reply.code(400).send({ error: "no_address", message: "Enter an address to send the test email to (or set your own recovery email under Your account)." });
    if (!allow(`${tenant}:mail`, TEST_LIMIT.mail)) return reply.code(429).send({ error: "rate_limited", message: "Too many test emails in the last hour. Try again later." });
    let result: { ok: boolean; detail: string };
    const bad = m.provider === "smtp" ? await publicHost(m.host) : null;
    if (bad) result = { ok: false, detail: bad };
    else {
      try {
        const mailer = mailerFromSettings(m, { ...(d.fetch ? { fetch: d.fetch } : {}), allowPrivate: d.allowPrivate() });
        await mailer.verify?.();
        await mailer.send(composeMail(to, "Q-Kuber test email", [
          `This is a test from the Q-Kuber workspace "${tenant}". Its mail now goes out through ${m.provider === "msg91" ? "MSG91" : `the mail server ${m.host}`}.`,
          "Nothing needs doing: passkey reset links and account notices for this workspace will look like this.",
        ]));
        result = { ok: true, detail: `Test email sent through ${m.provider === "msg91" ? "MSG91" : m.host}. Check the inbox (and spam folder) of the address you chose.` };
      } catch (e) {
        // Error text from a mail server can carry the login: Q-Kuber's own words only.
        const status = /HTTP (\d{3})/.exec(e instanceof Error ? e.message : "")?.[1];
        const code = (e as { code?: string; responseCode?: number }).responseCode ?? (e as { code?: string }).code;
        result = { ok: false, detail: m.provider === "msg91" ? `MSG91 refused the message${status ? ` (HTTP ${status})` : ""}. Check the auth key, the template id and that the sender's domain is verified.`
          : `The mail server refused or could not be reached${code ? ` (${String(code).slice(0, 20)})` : ""}. Check the host, port, security and login.` };
      }
    }
    await cell.identity.integrations.recordTest(tenant, principal, "mail", result.ok, result.detail);
    return result;
  });
}
