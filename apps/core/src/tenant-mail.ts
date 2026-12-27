/**
 * ORG-09: a workspace's mail goes out through its own message service (Settings → Admin): MSG91 or
 * SMTP, with its own key or password, its own sender and domain.
 *
 * Platform fallback (KUBER_MAIL_PLATFORM_FALLBACK, default on): a workspace with no service of its
 * own uses the deployment's (KUBER_MSG91_* or KUBER_SMTP_URL). This differs from the model fallback
 * on purpose: the mail Q-Kuber sends is account security mail (passkey reset links, "your recovery
 * email changed"), never book data, and it must reach a locked-out member of a workspace whose
 * administrator has not configured anything yet, or is the person locked out. An operator who wants
 * strictly per-workspace mail sets KUBER_MAIL_PLATFORM_FALLBACK=off.
 */
import type { ResolvedMail } from "@kuber/identity";
import type { Identity } from "@kuber/identity";
import { msg91Mailer, smtpMailer, type Mailer } from "./mailer.ts";

export type MailerFor = (tenant: string) => Promise<Mailer | null>;

/** A mailer for the workspace's own settings. */
export function mailerFromSettings(m: ResolvedMail, o: { fetch?: typeof fetch; allowPrivate?: boolean } = {}): Mailer {
  const from = m.fromName ? `${m.fromName.replace(/[<>"]/g, "")} <${m.from}>` : m.from;
  if (m.provider === "msg91") return msg91Mailer({ apiKey: m.apiKey, from: m.from, templateId: m.templateId, ...(m.fromName ? { fromName: m.fromName } : {}), ...(o.fetch ? { fetch: o.fetch } : {}) });
  const auth = m.username ? `${encodeURIComponent(m.username)}:${encodeURIComponent(m.password ?? "")}@` : "";
  // A workspace's mail server always needs TLS, unless the operator allows private endpoints (a local catcher in development).
  return smtpMailer(`${m.security === "tls" ? "smtps" : "smtp"}://${auth}${m.host}:${m.port}`, from, { strict: !(o.allowPrivate ?? process.env.KUBER_INTEGRATIONS_ALLOW_PRIVATE === "true") });
}

export class TenantMail {
  private cache = new Map<string, { version: number; mailer: Mailer }>();
  constructor(private cell: { identity: Identity }, private o: { platform: Mailer | null; fallback: boolean; build?: (m: ResolvedMail) => Mailer }) {}

  /** The workspace's own mailer; else the platform's when the fallback is on; else null (mail is off for this workspace). */
  readonly mailerFor: MailerFor = async (tenant) => {
    const own = await this.cell.identity.integrations.resolveMail(tenant);
    if (own) {
      const c = this.cache.get(tenant);
      if (c && c.version === own.version) return c.mailer;
      const mailer = (this.o.build ?? mailerFromSettings)(own);
      this.cache.set(tenant, { version: own.version, mailer });
      return mailer;
    }
    return this.o.fallback ? this.o.platform : null;
  };

  async effective(tenant: string): Promise<"workspace" | "platform" | "none"> {
    if (await this.cell.identity.integrations.resolveMail(tenant)) return "workspace";
    return this.o.fallback && this.o.platform ? "platform" : "none";
  }
  get platformAvailable() { return !!this.o.platform; }
}
