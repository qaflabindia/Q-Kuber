/**
 * ORG-07: self-service account reset by email (design 16.4, "recovery is audited").
 *
 * A member who can no longer sign in (lost or replaced the device that held their passkeys) asks
 * for a reset on the sign-in page with their workspace and email. When that email is the member's
 * VERIFIED recovery address, Q-Kuber emails a one-time link; opening it registers a new passkey for
 * the same principal (same role, books and maker-checker history) through the recovery enrolment
 * the operator tooling already uses (`identity-cli recover`), and revokes the member's other
 * passkeys and paired devices, and so every session bound to them.
 *
 *   member_emails        one verified recovery address per member: sealed with the tenant's data
 *                        key, found by a keyed blind index (equality only), unique per workspace
 *   email_verifications  one-time links that confirm a new address before it can receive resets
 *
 * Norms: tokens are 192-bit random, only their SHA-256 is stored, one-time and short-lived (reset
 * 30 minutes, confirmation 24 hours, only the newest one works); the request answers the same
 * whether or not the address belongs to anyone (no account enumeration) and the work happens after
 * the answer; requests are rate limited per address, per workspace and per member; setting or
 * removing an address needs a fresh passkey step-up; agents never have one; a superuser can turn
 * email reset off for the workspace (identity.settings.email_recovery). Every change is an event in
 * the tenant's identity stream (RecoveryEmailChanged, RecoveryIssued with channel "email",
 * RecoveryCompleted), never carrying the address itself.
 */
import { createHash, randomBytes } from "node:crypto";
import type { TransactionSql } from "postgres";
import type { EventStore, Migration, NewEvent } from "@kuber/eventstore";
import type { TenantKeys } from "@kuber/crypto";
import { STEP_UP_MAX_AGE_MS, stepUpFresh } from "@kuber/auth";
import { rlsForTables } from "./fin-migrations.ts";
import type { EmailHash, Signups } from "./signup.ts";

export const EMAIL_RECOVERY_MIGRATIONS: Migration[] = [{
  id: "identity-016-email-recovery",
  sql: `
CREATE TABLE identity.member_emails (
  tenant_id TEXT NOT NULL, principal TEXT NOT NULL, email TEXT NOT NULL, email_idx TEXT NOT NULL,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- The application role cannot delete: a removed address is overwritten and marked, never kept.
  removed_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, principal),
  FOREIGN KEY (tenant_id, principal) REFERENCES identity.members (tenant_id, principal));
CREATE UNIQUE INDEX member_emails_one_per_address ON identity.member_emails (tenant_id, email_idx) WHERE removed_at IS NULL;
CREATE TABLE identity.email_verifications (
  tenant_id TEXT NOT NULL, token_hash TEXT NOT NULL, principal TEXT NOT NULL, email TEXT NOT NULL, email_idx TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), expires_at TIMESTAMPTZ NOT NULL, used_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, token_hash),
  FOREIGN KEY (tenant_id, principal) REFERENCES identity.members (tenant_id, principal));
ALTER TABLE identity.enrolments ADD COLUMN recovery_channel TEXT CHECK (recovery_channel IN ('operator', 'email'));
ALTER TABLE identity.settings ADD COLUMN email_recovery BOOLEAN NOT NULL DEFAULT true;` + rlsForTables("identity", ["member_emails", "email_verifications"]),
}];

/** Contexts the sealed addresses are bound to (see SEALED_COLUMNS in the core). */
export const memberEmailCtx = (principal: string) => `identity.member_emails.email|${principal}`;
export const emailVerificationCtx = (tokenHash: string) => `identity.email_verifications.email|${tokenHash}`;

export const RESET_TTL_MS = 30 * 60_000;
export const CONFIRM_TTL_MS = 24 * 3600_000;
/** Rate limits: resets per address per 15 minutes, per workspace per hour, and issued per member per hour. */
export const RESET_LIMITS = { perAddress: 3, perAddressWindowMs: 15 * 60_000, perTenant: 30, perTenantWindowMs: 3600_000, perMemberPerHour: 3 } as const;

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** Lower-cased and trimmed; null when it is not a plausible single address (no display names, no lists). */
export function normalizeEmail(raw: string): string | null {
  const e = String(raw ?? "").trim().toLowerCase();
  return e.length <= 254 && EMAIL_RE.test(e) ? e : null;
}
/** "l•••@example.com": enough for the person to recognise it on a screen, not the whole address. */
export const maskEmail = (e: string) => { const [u, d] = e.split("@"); return `${u!.slice(0, 1)}${"•".repeat(Math.max(1, Math.min(u!.length - 1, 6)))}@${d}`; };

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** What the email module needs from Identity (kept narrow, like IdentityHost). */
export interface EmailRecoveryHost {
  now(): number;
  error(code: string, message: string, status?: number): Error;
  lockTenant(tx: TransactionSql, tenant: string): Promise<void>;
  audit(tx: TransactionSql, tenant: string, by: string, events: NewEvent[]): Promise<void>;
  /** Issue a recovery enrolment in `tx` (the same code `identity-cli recover` gives). */
  issueRecovery(tx: TransactionSql, keys: TenantKeys, tenant: string, by: string, principal: string,
    i: { reason: string; ttlMs: number; revokeExisting: boolean; channel: "operator" | "email" }): Promise<{ token: string; expiresAt: string; displayName: string }>;
}

export interface RecoveryEmailStatus {
  /** The verified address, in full: only its owner (or the operator) reads this. */
  email: string | null; verifiedAt: string | null;
  /** An address waiting for its confirmation link to be opened, masked. */
  pending: string | null; pendingExpiresAt: string | null;
  /** Whether this workspace allows reset by email at all. */
  emailRecovery: boolean;
}
/** A message the core's mailer sends; Identity never talks to a mail server itself. */
export interface ResetMail { to: string; token: string; principal: string; displayName: string; expiresAt: string }
export interface ConfirmMail { to: string; token: string; principal: string; expiresAt: string }

/** Sliding-window counter per key, in process (one core instance per cell, like the replay cache's fallback). */
class Window {
  private readonly hits = new Map<string, number[]>();
  /** Record a hit and say whether it is within `limit` for `windowMs`. */
  hit(key: string, limit: number, windowMs: number, now: number): boolean {
    const since = now - windowMs;
    const h = (this.hits.get(key) ?? []).filter((t) => t > since);
    const ok = h.length < limit;
    if (ok) h.push(now);
    this.hits.set(key, h);
    if (this.hits.size > 50_000) for (const [k, v] of this.hits) if (!v.some((t) => t > since)) this.hits.delete(k);
    return ok;
  }
}

export class EmailRecovery {
  private readonly window = new Window();
  constructor(private readonly store: EventStore, private readonly host: EmailRecoveryHost, private readonly directory: Signups) {}

  private async enabled(tx: TransactionSql, tenant: string) {
    const [r] = await tx<{ email_recovery: boolean }[]>`SELECT email_recovery FROM identity.settings WHERE tenant_id = ${tenant}`;
    return r?.email_recovery ?? true;
  }

  private async activePerson(tx: TransactionSql, tenant: string, principal: string) {
    const [m] = await tx<{ role: string }[]>`SELECT role FROM identity.members WHERE tenant_id = ${tenant} AND principal = ${principal} AND status = 'active'`;
    if (!m || m.role === "agent") throw this.host.error("not_found", `${principal} is not an active member of workspace ${tenant}`, 404);
  }

  async status(tenant: string, principal: string): Promise<RecoveryEmailStatus> {
    const keys = await this.store.keys(tenant);
    return this.store.tenantTx(tenant, async (tx) => {
      const [e] = await tx<{ email: string; verified_at: Date }[]>`SELECT email, verified_at FROM identity.member_emails WHERE tenant_id = ${tenant} AND principal = ${principal} AND removed_at IS NULL`;
      const [p] = await tx<{ token_hash: string; email: string; expires_at: Date }[]>`
        SELECT token_hash, email, expires_at FROM identity.email_verifications
        WHERE tenant_id = ${tenant} AND principal = ${principal} AND used_at IS NULL AND expires_at > now() ORDER BY created_at DESC LIMIT 1`;
      return {
        email: e ? keys.openText(e.email, memberEmailCtx(principal)) : null, verifiedAt: e ? e.verified_at.toISOString() : null,
        pending: p ? maskEmail(keys.openText(p.email, emailVerificationCtx(p.token_hash))) : null, pendingExpiresAt: p ? p.expires_at.toISOString() : null,
        emailRecovery: await this.enabled(tx, tenant),
      };
    });
  }

  /**
   * The signed-in member asks to use `email` for resets: a confirmation link goes to it, and it
   * counts only once that link is opened. Needs a fresh step-up (a stolen session alone must not
   * be able to point the account's reset at an attacker's mailbox). Earlier links stop working.
   */
  async requestChange(tenant: string, principal: string, rawEmail: string, i: { stepUpAt?: number }): Promise<ConfirmMail> {
    if (!stepUpFresh({ principal, su: i.stepUpAt }, this.host.now(), STEP_UP_MAX_AGE_MS))
      throw this.host.error("step_up_required", "confirm with your passkey first, then set your recovery email", 403);
    const email = normalizeEmail(rawEmail);
    if (!email) throw this.host.error("bad_email", "enter one email address, like name@example.com");
    const keys = await this.store.keys(tenant);
    const hash = await this.directory.hasher();
    return this.store.tenantTx(tenant, async (tx) => {
      await this.host.lockTenant(tx, tenant);
      await this.activePerson(tx, tenant, principal);
      const [recent] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM identity.email_verifications
        WHERE tenant_id = ${tenant} AND principal = ${principal} AND created_at > now() - interval '1 hour'`;
      if ((recent?.n ?? 0) >= 5) throw this.host.error("rate_limited", "too many confirmation emails in the last hour: try again later", 429);
      await tx`UPDATE identity.email_verifications SET used_at = now() WHERE tenant_id = ${tenant} AND principal = ${principal} AND used_at IS NULL`;
      const mail = await this.startConfirmation(tx, keys, tenant, principal, email, hash);
      await this.host.audit(tx, tenant, principal, [{ type: "RecoveryEmailChanged", data: { principal, change: "requested" } }]);
      return mail;
    });
  }

  /** A confirmation link for `email` (already normalized), in the caller's transaction: a requested change, or a first user's sign-up (ORG-14). */
  async startConfirmation(tx: TransactionSql, keys: TenantKeys, tenant: string, principal: string, email: string, directoryHash: EmailHash): Promise<ConfirmMail> {
    const token = randomBytes(24).toString("base64url"), hash = sha(token);
    const expiresAt = new Date(this.host.now() + CONFIRM_TTL_MS);
    await tx`INSERT INTO identity.email_verifications (tenant_id, token_hash, principal, email, email_idx, expires_at)
      VALUES (${tenant}, ${hash}, ${principal}, ${keys.seal(email, emailVerificationCtx(hash))}, ${keys.index("member-email", email)}, ${expiresAt})`;
    await this.directory.record(tx, tenant, principal, "pending", email, directoryHash);
    return { to: email, token, principal, expiresAt: expiresAt.toISOString() };
  }

  /**
   * Open a confirmation link: the address becomes the member's recovery email. Answers the
   * previous address (if any) so the core can tell it that it no longer receives resets.
   */
  async confirm(tenant: string, token: string): Promise<{ principal: string; email: string; previous: string | null }> {
    const hash = sha(String(token ?? ""));
    const keys = await this.store.keys(tenant);
    const directoryHash = await this.directory.hasher();
    return this.store.tenantTx(tenant, async (tx) => {
      await this.host.lockTenant(tx, tenant);
      const [v] = await tx<{ principal: string; email: string; email_idx: string }[]>`
        SELECT principal, email, email_idx FROM identity.email_verifications
        WHERE tenant_id = ${tenant} AND token_hash = ${hash} AND used_at IS NULL AND expires_at > now() FOR UPDATE`;
      if (!v) throw this.host.error("bad_code", "that confirmation link is not valid (used, expired, replaced by a newer one, or for another workspace)", 403);
      await this.activePerson(tx, tenant, v.principal).catch(() => { throw this.host.error("bad_code", "that confirmation link is for someone who is no longer an active member", 403); });
      // An address can recover one account per workspace. A former member's address is released.
      const [taken] = await tx<{ principal: string; status: string }[]>`
        SELECT e.principal, m.status FROM identity.member_emails e JOIN identity.members m USING (tenant_id, principal)
        WHERE e.tenant_id = ${tenant} AND e.email_idx = ${v.email_idx} AND e.principal <> ${v.principal} AND e.removed_at IS NULL`;
      if (taken?.status === "active") throw this.host.error("email_taken", "that address is already the recovery email of another member of this workspace", 409);
      if (taken) await this.clear(tx, keys, tenant, taken.principal);
      const email = keys.openText(v.email, emailVerificationCtx(hash));
      const [prev] = await tx<{ email: string }[]>`SELECT email FROM identity.member_emails WHERE tenant_id = ${tenant} AND principal = ${v.principal} AND removed_at IS NULL`;
      const previous = prev ? keys.openText(prev.email, memberEmailCtx(v.principal)) : null;
      await this.write(tx, keys, tenant, v.principal, email);
      await this.verifiedInDirectory(tx, tenant, v.principal, email, directoryHash);
      await tx`UPDATE identity.email_verifications SET used_at = now() WHERE tenant_id = ${tenant} AND token_hash = ${hash}`;
      await this.host.audit(tx, tenant, v.principal, [{ type: "RecoveryEmailChanged", data: { principal: v.principal, change: "verified" } }]);
      return { principal: v.principal, email, previous: previous && previous !== email ? previous : null };
    });
  }

  private async write(tx: TransactionSql, keys: TenantKeys, tenant: string, principal: string, email: string) {
    await tx`INSERT INTO identity.member_emails (tenant_id, principal, email, email_idx)
      VALUES (${tenant}, ${principal}, ${keys.seal(email, memberEmailCtx(principal))}, ${keys.index("member-email", email)})
      ON CONFLICT (tenant_id, principal) DO UPDATE SET email = EXCLUDED.email, email_idx = EXCLUDED.email_idx, verified_at = now(), updated_at = now(), removed_at = NULL`;
  }

  private async verifiedInDirectory(tx: TransactionSql, tenant: string, principal: string, email: string, hash: EmailHash) {
    await this.directory.record(tx, tenant, principal, "recovery", email, hash);
    await this.directory.forget(tx, tenant, principal, "pending");
  }

  /** An address already proven (its sign-up link was opened): recovery email at once, in the caller's transaction. */
  async setProven(tx: TransactionSql, keys: TenantKeys, tenant: string, principal: string, email: string, hash: EmailHash) {
    await this.write(tx, keys, tenant, principal, email);
    await this.verifiedInDirectory(tx, tenant, principal, email, hash);
  }

  /** Take an address off a member: overwritten (the address is not kept) and marked removed. Answers the address it held. */
  private async clear(tx: TransactionSql, keys: TenantKeys, tenant: string, principal: string): Promise<string | null> {
    const [r] = await tx<{ email: string }[]>`SELECT email FROM identity.member_emails WHERE tenant_id = ${tenant} AND principal = ${principal} AND removed_at IS NULL FOR UPDATE`;
    if (!r) return null;
    await tx`UPDATE identity.member_emails SET email = ${keys.seal("", memberEmailCtx(principal))}, email_idx = ${"removed"}, removed_at = now(), updated_at = now()
      WHERE tenant_id = ${tenant} AND principal = ${principal}`;
    await this.directory.forget(tx, tenant, principal, "recovery");
    return keys.openText(r.email, memberEmailCtx(principal));
  }

  /** The member takes their recovery email off (fresh step-up, like setting one). Answers the removed address. */
  async remove(tenant: string, principal: string, i: { stepUpAt?: number }): Promise<string | null> {
    if (!stepUpFresh({ principal, su: i.stepUpAt }, this.host.now(), STEP_UP_MAX_AGE_MS))
      throw this.host.error("step_up_required", "confirm with your passkey first, then remove your recovery email", 403);
    const keys = await this.store.keys(tenant);
    return this.store.tenantTx(tenant, async (tx) => {
      await this.host.lockTenant(tx, tenant);
      await tx`UPDATE identity.email_verifications SET used_at = now() WHERE tenant_id = ${tenant} AND principal = ${principal} AND used_at IS NULL`;
      const removed = await this.clear(tx, keys, tenant, principal);
      await this.directory.forget(tx, tenant, principal, "pending");
      if (removed) await this.host.audit(tx, tenant, principal, [{ type: "RecoveryEmailChanged", data: { principal, change: "removed" } }]);
      return removed;
    });
  }

  /** Operator tooling: set a member's recovery email as verified (the operator vouches for it, as for `recover`). */
  async operatorSet(tenant: string, by: string, principal: string, rawEmail: string): Promise<string> {
    const email = normalizeEmail(rawEmail);
    if (!email) throw this.host.error("bad_email", "not a single email address");
    const keys = await this.store.keys(tenant);
    const hash = await this.directory.hasher();
    await this.store.tenantTx(tenant, async (tx) => {
      await this.host.lockTenant(tx, tenant);
      await this.activePerson(tx, tenant, principal);
      const [taken] = await tx<{ principal: string; status: string }[]>`
        SELECT e.principal, m.status FROM identity.member_emails e JOIN identity.members m USING (tenant_id, principal)
        WHERE e.tenant_id = ${tenant} AND e.email_idx = ${keys.index("member-email", email)} AND e.principal <> ${principal} AND e.removed_at IS NULL`;
      if (taken?.status === "active") throw this.host.error("email_taken", `that address is already the recovery email of ${taken.principal}`, 409);
      if (taken) await this.clear(tx, keys, tenant, taken.principal);
      await this.write(tx, keys, tenant, principal, email);
      await this.directory.record(tx, tenant, principal, "recovery", email, hash);
      await this.host.audit(tx, tenant, by, [{ type: "RecoveryEmailChanged", data: { principal, change: "operator" } }]);
    });
    return email;
  }

  /** The verified recovery address of an active member (notifications), or null. */
  async addressOf(tenant: string, principal: string): Promise<string | null> {
    const keys = await this.store.keys(tenant);
    const [r] = await this.store.tenantTx(tenant, (tx) => tx<{ email: string }[]>`
      SELECT e.email FROM identity.member_emails e JOIN identity.members m USING (tenant_id, principal)
      WHERE e.tenant_id = ${tenant} AND e.principal = ${principal} AND m.status = 'active' AND e.removed_at IS NULL`);
    return r ? keys.openText(r.email, memberEmailCtx(principal)) : null;
  }

  /** A role change re-keys the principal: the address moves with the person (re-sealed under the new principal), in the change's transaction. */
  async move(tx: TransactionSql, keys: TenantKeys, tenant: string, from: string, to: string) {
    await tx`UPDATE identity.email_verifications SET used_at = now() WHERE tenant_id = ${tenant} AND principal = ${from} AND used_at IS NULL`;
    // The address is still in use, under the new principal: its directory rows move before the old one is cleared.
    await this.directory.move(tx, tenant, from, to);
    const email = await this.clear(tx, keys, tenant, from);
    if (email) await this.write(tx, keys, tenant, to, email);
  }

  /**
   * A reset asked for on the sign-in page. Answers what to email, or null — and the caller tells
   * the person the same thing either way. Null when: the workspace or address is unknown, the
   * address is not a verified recovery email of an active person, email reset is off, or a rate
   * limit is reached. Issuing replaces the member's earlier recovery codes (only the newest works).
   */
  async requestReset(tenant: string, rawEmail: string): Promise<ResetMail | null> {
    const email = normalizeEmail(rawEmail);
    if (!email || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(tenant)) return null;
    const now = this.host.now();
    if (!this.window.hit(`t|${tenant}`, RESET_LIMITS.perTenant, RESET_LIMITS.perTenantWindowMs, now)) return null;
    // Keys are created on first use: never for a workspace name someone merely typed.
    const [any] = await this.store.tenantTx(tenant, (tx) => tx`SELECT 1 FROM identity.member_emails WHERE tenant_id = ${tenant} AND removed_at IS NULL LIMIT 1`);
    if (!any) return null;
    let keys: TenantKeys;
    try { keys = await this.store.keys(tenant); } catch { return null; }     // crypto-shredded
    const idx = keys.index("member-email", email);
    if (!this.window.hit(`a|${tenant}|${idx}`, RESET_LIMITS.perAddress, RESET_LIMITS.perAddressWindowMs, now)) return null;
    return this.store.tenantTx(tenant, async (tx) => {
      if (!(await this.enabled(tx, tenant))) return null;
      const [m] = await tx<{ principal: string }[]>`
        SELECT e.principal FROM identity.member_emails e JOIN identity.members m USING (tenant_id, principal)
        WHERE e.tenant_id = ${tenant} AND e.email_idx = ${idx} AND e.removed_at IS NULL AND m.status = 'active' AND m.role <> 'agent'`;
      if (!m) return null;
      await this.host.lockTenant(tx, tenant);
      const [n] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM identity.enrolments
        WHERE tenant_id = ${tenant} AND principal = ${m.principal} AND purpose = 'recovery' AND recovery_channel = 'email' AND created_at > now() - interval '1 hour'`;
      if ((n?.n ?? 0) >= RESET_LIMITS.perMemberPerHour) return null;
      const r = await this.host.issueRecovery(tx, keys, tenant, "system:email-recovery", m.principal,
        { reason: "reset requested by email from the sign-in page", ttlMs: RESET_TTL_MS, revokeExisting: true, channel: "email" });
      return { to: email, token: r.token, principal: m.principal, displayName: r.displayName, expiresAt: r.expiresAt };
    });
  }
}
