/**
 * Outbound email (ORG-07): the one place the core talks to a mail service. Used for account
 * reset links, recovery-email confirmations and "your passkeys were reset" notices; nothing
 * financial is ever emailed from here. Two transports, MSG91 first when it is configured:
 *
 *   MSG91 (the message service LENS uses), HTTPS API v5 /email/send with a template:
 *   KUBER_MSG91_API_KEY          MSG91 auth key (MSG91_API_KEY is accepted too, as LENS names it)
 *   KUBER_MSG91_EMAIL_FROM       sender on a domain verified in MSG91 (or MSG91_EMAIL_FROM)
 *   KUBER_MSG91_EMAIL_TEMPLATE_ID  an MSG91 email template using the variables
 *                                ##subject## ##heading## ##message## ##link## ##link_label## ##note## ##app_name##
 *                                (or MSG91_EMAIL_TEMPLATE_ID); MSG91 sends only registered templates
 *
 *   SMTP:
 *   KUBER_SMTP_URL   smtp://user:pass@host:587 (STARTTLS required) or smtps://user:pass@host:465;
 *                    smtp://host:1025 to a local catcher such as Mailpit is allowed only for
 *                    localhost/mailpit hosts (no credentials, no TLS: development)
 *   KUBER_MAIL_FROM  the sender, e.g. "Q-Kuber <no-reply@kuber.example.com>" (default no-reply@<rp id>)
 *   KUBER_PUBLIC_URL where emailed links point (default: the first WEBAUTHN_ORIGIN)
 *
 * With neither configured there is no mailer: reset by email answers that it is not set up on this
 * server, and the operator's `identity-cli recover` remains the way back in.
 */
import nodemailer from "nodemailer";

export interface Mail {
  to: string; subject: string; text: string; html: string;
  /** The same content as parts, for template-based services (MSG91). */
  parts?: { paragraphs: string[]; link?: { url: string; label: string }; footer?: string };
}
export interface Mailer {
  readonly name: string;
  send(m: Mail): Promise<void>;
  /** Check the connection and login without sending (SMTP only). */
  verify?(): Promise<void>;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "mailpit", "mailhog"]);

/** An SMTP mailer for `url`; refuses plaintext SMTP to anything but a local development catcher. */
export function smtpMailer(url: string, from: string, o: { strict?: boolean } = {}): Mailer {
  const u = new URL(url);
  if (u.protocol !== "smtp:" && u.protocol !== "smtps:") throw new Error("KUBER_SMTP_URL must be smtp:// or smtps://");
  // `strict` (a workspace's own server, ORG-09): TLS always, no local-catcher exception.
  const local = !o.strict && LOCAL_HOSTS.has(u.hostname);
  const secure = u.protocol === "smtps:";
  const transport = nodemailer.createTransport({
    host: u.hostname, port: Number(u.port || (secure ? 465 : local ? 1025 : 587)), secure,
    // Credentials never travel in the clear: STARTTLS is required except to a local catcher.
    requireTLS: !secure && !local, ignoreTLS: local && !secure,
    ...(u.username ? { auth: { user: decodeURIComponent(u.username), pass: decodeURIComponent(u.password) } } : {}),
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
  });
  return {
    name: `smtp ${u.hostname}:${u.port || (secure ? 465 : 587)}`,
    async send(m) { await transport.sendMail({ from, to: m.to, subject: m.subject, text: m.text, html: m.html }); },
    async verify() { await transport.verify(); },
  };
}

export const MSG91_EMAIL_URL = "https://api.msg91.com/api/v5/email/send";

/** MSG91's email API: one registered template, filled with the message's parts. */
export function msg91Mailer(o: { apiKey: string; from: string; templateId: string; fromName?: string; fetch?: typeof fetch }): Mailer {
  const from = o.from.replace(/^.*<([^>]+)>\s*$/, "$1").trim();
  const domain = from.split("@")[1] ?? "";
  if (!domain) throw new Error("the MSG91 sender must be an email address on a domain verified in MSG91");
  const f = o.fetch ?? fetch;
  return {
    name: `msg91 ${domain}`,
    async send(m) {
      const p = m.parts ?? { paragraphs: [m.text] };
      const res = await f(MSG91_EMAIL_URL, {
        method: "POST", headers: { "content-type": "application/json", accept: "application/json", authkey: o.apiKey },
        body: JSON.stringify({
          recipients: [{ to: [{ email: m.to }], variables: {
            subject: m.subject, heading: m.subject, message: p.paragraphs.join("\n\n"),
            link: p.link?.url ?? "", link_label: p.link?.label ?? "", note: p.footer ?? "", app_name: "Q-Kuber" } }],
          from: { email: from, name: o.fromName ?? "Q-Kuber" }, domain, template_id: o.templateId,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      // The response body may echo the recipient: keep only the status in errors.
      if (!res.ok) throw new Error(`MSG91 email refused the message (HTTP ${res.status})`);
    },
  };
}

/** The configured mailer (MSG91 first, then SMTP), or null when neither is configured. */
export function mailerFromEnv(env: NodeJS.ProcessEnv = process.env, rpId = "localhost"): Mailer | null {
  const msgKey = (env.KUBER_MSG91_API_KEY ?? env.MSG91_API_KEY)?.trim();
  if (msgKey) {
    const from = (env.KUBER_MSG91_EMAIL_FROM ?? env.MSG91_EMAIL_FROM)?.trim(), templateId = (env.KUBER_MSG91_EMAIL_TEMPLATE_ID ?? env.MSG91_EMAIL_TEMPLATE_ID)?.trim();
    if (!from || !templateId) throw new Error("MSG91 email needs KUBER_MSG91_EMAIL_FROM (a sender on a verified domain) and KUBER_MSG91_EMAIL_TEMPLATE_ID (see apps/core/src/mailer.ts)");
    return msg91Mailer({ apiKey: msgKey, from, templateId });
  }
  const url = env.KUBER_SMTP_URL?.trim();
  if (!url) return null;
  return smtpMailer(url, env.KUBER_MAIL_FROM?.trim() || `Q-Kuber <no-reply@${rpId}>`);
}

/** Tests and development: keeps every message. */
export class MemoryMailer implements Mailer {
  readonly name = "memory";
  readonly outbox: Mail[] = [];
  async send(m: Mail) { this.outbox.push(m); }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A plain message with at most one button-style link: text and HTML say the same thing. */
export function composeMail(to: string, subject: string, paragraphs: string[], link?: { url: string; label: string }, footer?: string): Mail {
  const text = [...paragraphs, ...(link ? [`${link.label}: ${link.url}`] : []), ...(footer ? [footer] : [])].join("\n\n") + "\n";
  const html = `<!doctype html><html><body style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:15px;line-height:1.5;color:#1d1b16;max-width:560px;margin:24px auto;padding:0 16px">
${paragraphs.map((p) => `<p>${esc(p)}</p>`).join("\n")}
${link ? `<p><a href="${esc(link.url)}" style="display:inline-block;background:#8a6a2b;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px">${esc(link.label)}</a></p>
<p style="font-size:13px;color:#6b665c">Or open this address: <br><span style="word-break:break-all">${esc(link.url)}</span></p>` : ""}
${footer ? `<p style="font-size:13px;color:#6b665c">${esc(footer)}</p>` : ""}
</body></html>`;
  return { to, subject, text, html, parts: { paragraphs, ...(link ? { link } : {}), ...(footer ? { footer } : {}) } };
}
