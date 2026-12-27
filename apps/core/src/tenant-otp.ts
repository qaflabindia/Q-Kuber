/**
 * The workspace's own OTP service: one-time codes by SMS through MSG91's OTP API (as LENS sends them),
 * with the workspace's own auth key and DLT-approved template (Settings → Admin, or while setting up a
 * new business).
 *
 *   TenantOtp.send(tenant, purpose, mobile)          a fresh code to that number; only its hash is kept
 *   TenantOtp.verify(tenant, purpose, mobile, code)  true once, within the expiry, before too many wrong tries
 *
 * Q-Kuber makes the code (crypto random) and MSG91 only delivers it, so the code never has to be read
 * back from the provider. Codes are kept in memory per core process with a short expiry: they are
 * proof of possession for a moment, never a credential, and a restart only means "send another".
 * Q-Kuber never signs anyone in with an SMS code (passkeys only); the channel proves a number belongs
 * to someone.
 */
import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import type { Identity, ResolvedOtp } from "@kuber/identity";
import { normaliseMobile } from "@kuber/contracts/integrations";

export const MSG91_OTP_URL = "https://api.msg91.com/api/v5/otp";
const MAX_TRIES = 5;
const RESEND_GAP_MS = 30_000;

export class OtpError extends Error {
  constructor(readonly code: "not_configured" | "bad_mobile" | "too_soon" | "refused", message: string) { super(message); }
}

/** One MSG91 OTP send. Q-Kuber's own error words only: a provider body could echo the key. */
export async function sendMsg91Otp(o: Pick<ResolvedOtp, "apiKey" | "templateId" | "expiryMinutes">, mobile: string, code: string, f: typeof fetch = fetch): Promise<void> {
  let res: Response;
  try {
    res = await f(MSG91_OTP_URL, {
      method: "POST", headers: { "content-type": "application/json", authkey: o.apiKey },
      body: JSON.stringify({ template_id: o.templateId, mobile, otp: code, otp_expiry: o.expiryMinutes }), signal: AbortSignal.timeout(10_000),
    });
  } catch { throw new OtpError("refused", "MSG91 could not be reached."); }
  // MSG91 answers 200 with {"type":"error"} for a bad template or number.
  const body = (await res.json().catch(() => null)) as { type?: string } | null;
  if (!res.ok || body?.type === "error")
    throw new OtpError("refused", `MSG91 did not send the code${res.ok ? "" : ` (HTTP ${res.status})`}. Check the auth key, that the OTP template id is DLT-approved and has an ##OTP## variable, and the number.`);
}

const hash = (tenant: string, purpose: string, mobile: string, code: string) => createHash("sha256").update(`${tenant}|${purpose}|${mobile}|${code}`).digest();

export class TenantOtp {
  private codes = new Map<string, { hash: Buffer; expires: number; sentAt: number; tries: number }>();
  constructor(private cell: { identity: Identity }, private o: { fetch?: typeof fetch; now?: () => number } = {}) {}
  private now() { return this.o.now?.() ?? Date.now(); }

  async effective(tenant: string): Promise<"workspace" | "none"> {
    return (await this.cell.identity.integrations.resolveOtp(tenant)) ? "workspace" : "none";
  }

  /** Send a fresh code. Returns the normalised number and when the code expires. */
  async send(tenant: string, purpose: string, rawMobile: string): Promise<{ mobile: string; expiresAt: string }> {
    const otp = await this.cell.identity.integrations.resolveOtp(tenant);
    if (!otp) throw new OtpError("not_configured", "Save the OTP service first.");
    const mobile = normaliseMobile(rawMobile);
    if (!mobile) throw new OtpError("bad_mobile", "Enter a mobile number with its country code, e.g. +91 98765 43210.");
    const key = `${tenant}|${purpose}|${mobile}`, now = this.now();
    const prev = this.codes.get(key);
    if (prev && now - prev.sentAt < RESEND_GAP_MS) throw new OtpError("too_soon", "A code was just sent. Wait half a minute before asking for another.");
    const code = String(randomInt(0, 10 ** otp.codeLength)).padStart(otp.codeLength, "0");
    await sendMsg91Otp(otp, mobile, code, this.o.fetch);
    const expires = now + otp.expiryMinutes * 60_000;
    this.codes.set(key, { hash: hash(tenant, purpose, mobile, code), expires, sentAt: now, tries: 0 });
    this.prune(now);
    return { mobile: `+${mobile}`, expiresAt: new Date(expires).toISOString() };
  }

  /** True once for the right code within its expiry; wrong tries count, and the code is gone after five. */
  verify(tenant: string, purpose: string, rawMobile: string, code: string): boolean {
    const mobile = normaliseMobile(rawMobile);
    if (!mobile) return false;
    const key = `${tenant}|${purpose}|${mobile}`, c = this.codes.get(key);
    if (!c || c.expires < this.now()) { this.codes.delete(key); return false; }
    const ok = timingSafeEqual(c.hash, hash(tenant, purpose, mobile, code.trim()));
    if (ok || ++c.tries >= MAX_TRIES) this.codes.delete(key);
    return ok;
  }

  private prune(now: number) {
    if (this.codes.size < 1000) return;
    for (const [k, v] of this.codes) if (v.expires < now) this.codes.delete(k);
  }
}
