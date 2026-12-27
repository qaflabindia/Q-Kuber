/**
 * Email-first self sign-up (ORG-14): an address must not silently get a second workspace.
 *
 *   email_directory  who uses an address, across workspaces: a keyed hash of it, never the address,
 *                    written when it is registered ('pending'), confirmed, changed or removed
 *                    ('recovery'). Identity tables are per workspace with per-workspace keys, so this
 *                    is the one place a sign-up can ask "does this address already have a workspace?"
 *   signup_requests  the emailed sign-up links: one-time, 30 minutes, only the token's SHA-256 is
 *                    stored and the address and name are sealed. They belong to no workspace yet.
 *
 * Both are keyed with the keys of SIGNUP_SCOPE, a name no workspace can have. A directory row is in
 * its own workspace's rows, so crypto-shredding the workspace removes it (RETENTION "purge"), after
 * which the address counts as new. The answer to "is this address known" goes only into the email
 * to that address: never into a response, an error, a log or an event.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Sql, TransactionSql } from "postgres";
import type { EventStore, Migration } from "@kuber/eventstore";
import type { Keyring, TenantKeys } from "@kuber/crypto";
import { rlsForTables } from "./fin-migrations.ts";

/** The platform's own scope for sign-up data. It starts with "_", so no workspace can be called this. */
export const SIGNUP_SCOPE = "_signup";
export const SIGNUP_TTL_MS = 30 * 60_000;
/** Sign-up emails to one address per window (the web tier also limits per client address). */
export const SIGNUP_LIMITS = { perAddress: 3, perAddressWindowMs: 15 * 60_000 } as const;

export const SIGNUP_MIGRATIONS: Migration[] = [{
  id: "identity-020-signup-directory",
  sql: `
CREATE TABLE identity.email_directory (
  tenant_id TEXT NOT NULL, principal TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('pending', 'recovery')),
  -- A removed or replaced address is overwritten with '' (the application role cannot delete).
  email_hash TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, principal, kind));
CREATE INDEX email_directory_hash ON identity.email_directory (email_hash) WHERE email_hash <> '';
CREATE TABLE identity.signup_requests (
  tenant_id TEXT NOT NULL, token_hash TEXT NOT NULL, email TEXT NOT NULL, name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), expires_at TIMESTAMPTZ NOT NULL, used_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, token_hash));` + rlsForTables("identity", ["email_directory", "signup_requests"]),
}];

export const signupEmailCtx = (tokenHash: string) => `identity.signup_requests.email|${tokenHash}`;
export const signupNameCtx = (tokenHash: string) => `identity.signup_requests.name|${tokenHash}`;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const HASH_PURPOSE = "signup-email";

export type DirectoryKind = "pending" | "recovery";
/** The directory's hash of an address already normalized. */
export type EmailHash = (email: string) => string;

async function put(tx: TransactionSql, tenant: string, principal: string, kind: DirectoryKind, hash: string) {
  await tx`INSERT INTO identity.email_directory (tenant_id, principal, kind, email_hash) VALUES (${tenant}, ${principal}, ${kind}, ${hash})
    ON CONFLICT (tenant_id, principal, kind) DO UPDATE SET email_hash = EXCLUDED.email_hash, updated_at = now()`;
}

/**
 * A firm's name as compared at setup: case, punctuation and spacing aside, "Pvt" is "Private" and
 * "Ltd" is "Limited", and initials run together ("L.L.P." is "LLP").
 */
export function firmKey(name: string): string {
  const words = String(name ?? "").normalize("NFKC").toLowerCase().replace(/['’]/g, "").replace(/&/g, " and ")
    .split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
  const out: string[] = [];
  let initials = "";
  for (const w of words) {
    if ([...w].length === 1) { initials += w; continue; }
    if (initials) { out.push(initials); initials = ""; }
    out.push(w === "pvt" ? "private" : w === "ltd" ? "limited" : w);
  }
  if (initials) out.push(initials);
  return out.join(" ");
}

/** A request waiting to be opened: what its one-time code stands for. */
export interface SignupRequest { email: string; name: string }
/** What the core mails after a sign-up was asked for. `known`: the address already has a workspace. */
export interface SignupMail { to: string; name: string; token: string; known: boolean }

export interface SignupHost {
  now(): number;
  error(code: string, message: string, status?: number): Error;
}

export class Signups {
  private readonly hits = new Map<string, number[]>();
  private cached: Promise<TenantKeys> | null = null;
  constructor(private readonly store: EventStore, private readonly host: SignupHost) {}

  private keys() { return this.store.keys(SIGNUP_SCOPE); }

  /**
   * Fetch the hash before opening a transaction: loading keys takes its own connection. The index
   * key behind it never rotates (data keys do), so it is kept for the life of the process.
   */
  async hasher(): Promise<EmailHash> {
    this.cached ??= this.keys().catch((e) => { this.cached = null; throw e; });
    const keys = await this.cached;
    return (email) => keys.index(HASH_PURPOSE, email);
  }

  async record(tx: TransactionSql, tenant: string, principal: string, kind: DirectoryKind, email: string, hash: EmailHash) {
    await put(tx, tenant, principal, kind, hash(email));
  }

  async forget(tx: TransactionSql, tenant: string, principal: string, kind: DirectoryKind) {
    await tx`UPDATE identity.email_directory SET email_hash = '', updated_at = now() WHERE tenant_id = ${tenant} AND principal = ${principal} AND kind = ${kind}`;
  }

  /** A role change re-keys the principal: their rows move with them. */
  async move(tx: TransactionSql, tenant: string, from: string, to: string) {
    await tx`UPDATE identity.email_directory SET email_hash = '', updated_at = now() WHERE tenant_id = ${tenant} AND principal = ${to}`;
    await tx`INSERT INTO identity.email_directory (tenant_id, principal, kind, email_hash)
      SELECT tenant_id, ${to}, kind, email_hash FROM identity.email_directory WHERE tenant_id = ${tenant} AND principal = ${from} AND email_hash <> ''
      ON CONFLICT (tenant_id, principal, kind) DO UPDATE SET email_hash = EXCLUDED.email_hash, updated_at = now()`;
    await tx`UPDATE identity.email_directory SET email_hash = '', updated_at = now() WHERE tenant_id = ${tenant} AND principal = ${from}`;
  }

  /** Does an active person of any workspace use this address (confirmed or not)? */
  private async known(email: string): Promise<boolean> {
    const hash = (await this.hasher())(email);
    const rows = await this.store.systemTx((tx) => tx`
      SELECT 1 FROM identity.email_directory d JOIN identity.members m USING (tenant_id, principal)
      WHERE d.email_hash = ${hash} AND d.email_hash <> '' AND m.status = 'active' AND m.role <> 'agent' LIMIT 1`);
    return rows.length > 0;
  }

  /** Other workspaces where an active person has confirmed this same address. */
  async confirmedElsewhere(tenant: string, email: string): Promise<string[]> {
    const hash = (await this.hasher())(email);
    const rows = await this.store.systemTx((tx) => tx<{ tenant_id: string }[]>`
      SELECT DISTINCT d.tenant_id FROM identity.email_directory d JOIN identity.members m USING (tenant_id, principal)
      WHERE d.email_hash = ${hash} AND d.email_hash <> '' AND d.kind = 'recovery' AND d.tenant_id <> ${tenant}
        AND m.status = 'active' AND m.role <> 'agent' ORDER BY 1 LIMIT 25`);
    return rows.map((r) => r.tenant_id);
  }

  private allow(key: string): boolean {
    const now = this.host.now(), since = now - SIGNUP_LIMITS.perAddressWindowMs;
    const h = (this.hits.get(key) ?? []).filter((t) => t > since);
    const ok = h.length < SIGNUP_LIMITS.perAddress;
    if (ok) h.push(now);
    this.hits.set(key, h);
    if (this.hits.size > 50_000) for (const [k, v] of this.hits) if (!v.some((t) => t > since)) this.hits.delete(k);
    return ok;
  }

  /**
   * A sign-up asked for on the sign-in page, for an address already normalized. Answers what to
   * email, or null when the address has had its share of emails for now. Call after answering the
   * page: how long this takes depends on whether the address is known.
   */
  async request(email: string, name: string): Promise<SignupMail | null> {
    if (!this.allow((await this.hasher())(email))) return null;
    await this.purgeExpired();
    const known = await this.known(email);
    const token = randomBytes(24).toString("base64url"), hash = sha(token);
    const keys = await this.keys();
    await this.store.tenantTx(SIGNUP_SCOPE, (tx) => tx`INSERT INTO identity.signup_requests (tenant_id, token_hash, email, name, expires_at)
      VALUES (${SIGNUP_SCOPE}, ${hash}, ${keys.seal(email, signupEmailCtx(hash))}, ${keys.seal(name, signupNameCtx(hash))}, ${new Date(this.host.now() + SIGNUP_TTL_MS)})`);
    return { to: email, name, token, known };
  }

  private badLink() {
    return this.host.error("bad_code", "that sign-up link is not valid any more (used or expired): ask for a new one", 403);
  }

  /** What an unused, unexpired link stands for. */
  async inspect(token: string): Promise<SignupRequest> {
    const hash = sha(String(token ?? ""));
    const keys = await this.keys();
    const [r] = await this.store.tenantTx(SIGNUP_SCOPE, (tx) => tx<{ email: string; name: string }[]>`
      SELECT email, name FROM identity.signup_requests
      WHERE tenant_id = ${SIGNUP_SCOPE} AND token_hash = ${hash} AND used_at IS NULL AND expires_at > ${new Date(this.host.now())}`);
    if (!r) throw this.badLink();
    return { email: keys.openText(r.email, signupEmailCtx(hash)), name: keys.openText(r.name, signupNameCtx(hash)) };
  }

  /**
   * Use a link up inside the registration's transaction for workspace `tenant`, so it works once and
   * only if the workspace is really created. The transaction is put back in the workspace's scope.
   */
  async claim(tx: TransactionSql, tenant: string, token: string): Promise<void> {
    await tx`SELECT set_config('kuber.tenant', ${SIGNUP_SCOPE}, true)`;
    const claimed = await tx`UPDATE identity.signup_requests SET used_at = now()
      WHERE tenant_id = ${SIGNUP_SCOPE} AND token_hash = ${sha(String(token))} AND used_at IS NULL AND expires_at > ${new Date(this.host.now())} RETURNING token_hash`;
    await tx`SELECT set_config('kuber.tenant', ${tenant}, true)`;
    if (!claimed.length) throw this.badLink();
  }

  /** Expired and used requests are deleted: nothing of an address is kept past its link. */
  async purgeExpired(): Promise<number> {
    return this.store.tenantTx(SIGNUP_SCOPE, async (tx) => (await tx`
      DELETE FROM identity.signup_requests WHERE tenant_id = ${SIGNUP_SCOPE} AND (used_at IS NOT NULL OR expires_at <= ${new Date(this.host.now())})`).count);
  }
}

export const EMAIL_DIRECTORY_BACKFILL = "identity-020-signup-directory-backfill";

/**
 * Fill the directory once for the addresses workspaces already hold: confirmed recovery emails, and
 * each person's newest one still unconfirmed (its link may have expired). Runs with the owner
 * connection, which sees every workspace. Shredded workspaces are skipped (nothing of theirs can be read).
 */
export async function backfillEmailDirectory(owner: Sql, keyring: Keyring,
  ctx: { member: (principal: string) => string; verification: (tokenHash: string) => string }): Promise<number> {
  const [done] = await owner`SELECT 1 FROM public.schema_migrations WHERE id = ${EMAIL_DIRECTORY_BACKFILL}`;
  if (done) return 0;
  const confirmed = () => owner<{ tenant_id: string; principal: string; email: string }[]>`
    SELECT e.tenant_id, e.principal, e.email FROM identity.member_emails e
    WHERE e.removed_at IS NULL AND e.tenant_id NOT IN (SELECT tenant_id FROM keys.shredded)`;
  const pending = () => owner<{ tenant_id: string; principal: string; token_hash: string; email: string }[]>`
    SELECT DISTINCT ON (v.tenant_id, v.principal) v.tenant_id, v.principal, v.token_hash, v.email FROM identity.email_verifications v
    WHERE v.used_at IS NULL AND v.tenant_id NOT IN (SELECT tenant_id FROM keys.shredded)
    ORDER BY v.tenant_id, v.principal, v.created_at DESC`;
  const rows = [
    ...(await confirmed()).map((r) => ({ ...r, kind: "recovery" as const, context: ctx.member(r.principal) })),
    ...(await pending()).map((r) => ({ ...r, kind: "pending" as const, context: ctx.verification(r.token_hash) })),
  ];
  // Keys first, outside the transaction: the keyring may share the owner's (single-connection) pool.
  const keys = new Map<string, TenantKeys>();
  for (const tenant of new Set(rows.map((r) => r.tenant_id))) keys.set(tenant, await keyring.forTenant(tenant));
  const platform = rows.length ? await keyring.forTenant(SIGNUP_SCOPE) : null;
  return owner.begin(async (t) => {
    await t`SELECT pg_advisory_xact_lock(7337020)`;
    const [again] = await t`SELECT 1 FROM public.schema_migrations WHERE id = ${EMAIL_DIRECTORY_BACKFILL}`;
    if (again) return 0;
    for (const r of rows) {
      const email = keys.get(r.tenant_id)!.openText(r.email, r.context);
      await put(t, r.tenant_id, r.principal, r.kind, platform!.index(HASH_PURPOSE, email));
    }
    await t`INSERT INTO public.schema_migrations (id) VALUES (${EMAIL_DIRECTORY_BACKFILL})`;
    return rows.length;
  }) as Promise<number>;
}
