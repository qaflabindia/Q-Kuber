/**
 * Who is trying a demo organisation. Before the shared guest sign-in, a visitor gives a name, email and mobile
 * number and proves the address with a six-digit code sent to it (which also shows a person is there).
 *
 * The rows belong to no workspace (SIGNUP_SCOPE, never a demo organisation: its guest is a superuser there),
 * the personal fields are sealed, and only hashes of the request token and the code are stored. A request whose
 * code is never entered is deleted when it expires; a confirmed one is kept so the team can get in touch.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { EventStore, Migration } from "@kuber/eventstore";
import { rlsForTables } from "./fin-migrations.ts";
import { SIGNUP_SCOPE, type SignupHost } from "./signup.ts";

export const DEMO_CODE_TTL_MS = 10 * 60_000;
export const DEMO_CODE_ATTEMPTS = 5;
/** Code emails: to one address, and from the whole server, per window (the web tier also limits per client). */
export const DEMO_CODE_LIMITS = { perAddress: 3, perAddressWindowMs: 15 * 60_000, total: 200, totalWindowMs: 60 * 60_000 } as const;

export const DEMO_CONTACT_MIGRATIONS: Migration[] = [{
  id: "identity-021-demo-contacts",
  sql: `
CREATE TABLE identity.demo_contacts (
  tenant_id TEXT NOT NULL, contact_id TEXT NOT NULL,
  name TEXT NOT NULL, email TEXT NOT NULL, phone TEXT NOT NULL, organisation TEXT NOT NULL,
  workspace TEXT NOT NULL, code_hash TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), expires_at TIMESTAMPTZ NOT NULL, verified_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, contact_id));` + rlsForTables("identity", ["demo_contacts"]),
}];

export const demoContactCtx = (column: "name" | "email" | "phone" | "organisation", id: string) => `identity.demo_contacts.${column}|${id}`;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export interface DemoContact { name: string; email: string; phone: string; organisation: string; workspace: string }

/** A mobile number as dialled: an optional +, then 8 to 15 digits. Null when it is not one. */
export function normalizePhone(raw: string): string | null {
  const s = String(raw ?? "").replace(/[\s().-]/g, "");
  return /^\+?\d{8,15}$/.test(s) ? s : null;
}

export class DemoContacts {
  private readonly hits = new Map<string, number[]>();
  constructor(private readonly store: EventStore, private readonly host: SignupHost) {}

  private keys() { return this.store.keys(SIGNUP_SCOPE); }

  private allow(key: string, max: number, windowMs: number): boolean {
    const now = this.host.now(), h = (this.hits.get(key) ?? []).filter((t) => t > now - windowMs);
    const ok = h.length < max;
    if (ok) h.push(now);
    this.hits.set(key, h);
    if (this.hits.size > 50_000) this.hits.clear();
    return ok;
  }

  private bad(message: string) { return this.host.error("bad_code", message, 403); }

  /** Store the details and make the code to email. `email` and `phone` are already normalized. */
  async request(c: DemoContact): Promise<{ token: string; code: string }> {
    const L = DEMO_CODE_LIMITS;
    if (!this.allow(`to|${c.email}`, L.perAddress, L.perAddressWindowMs) || !this.allow("all", L.total, L.totalWindowMs))
      throw this.host.error("rate_limited", "Too many codes were asked for. Wait a little and try again.", 429);
    await this.purgeExpired();
    const token = randomBytes(24).toString("base64url"), code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const id = sha(token), keys = await this.keys();
    const seal = (column: Parameters<typeof demoContactCtx>[0]) => keys.seal(c[column], demoContactCtx(column, id));
    await this.store.tenantTx(SIGNUP_SCOPE, (tx) => tx`INSERT INTO identity.demo_contacts
      (tenant_id, contact_id, name, email, phone, organisation, workspace, code_hash, expires_at)
      VALUES (${SIGNUP_SCOPE}, ${id}, ${seal("name")}, ${seal("email")}, ${seal("phone")}, ${seal("organisation")}, ${c.workspace},
        ${sha(`${token}:${code}`)}, ${new Date(this.host.now() + DEMO_CODE_TTL_MS)})`);
    return { token, code };
  }

  /** Check the emailed code for one demo workspace. Right: the request is used up and its details returned. */
  async confirm(token: string, code: string, workspace: string): Promise<DemoContact> {
    const id = sha(String(token)), now = new Date(this.host.now()), keys = await this.keys();
    // The attempt is counted in its own committed statement, so a wrong code cannot be rolled back and retried.
    const [r] = await this.store.tenantTx(SIGNUP_SCOPE, (tx) => tx<(DemoContact & { code_hash: string })[]>`
      UPDATE identity.demo_contacts SET attempts = attempts + 1
      WHERE tenant_id = ${SIGNUP_SCOPE} AND contact_id = ${id} AND workspace = ${workspace} AND verified_at IS NULL
        AND expires_at > ${now} AND attempts < ${DEMO_CODE_ATTEMPTS}
      RETURNING name, email, phone, organisation, workspace, code_hash`);
    if (!r) throw this.bad("That code has expired or was tried too often. Ask for a new one.");
    if (!timingSafeEqual(Buffer.from(r.code_hash), Buffer.from(sha(`${token}:${String(code).trim()}`)))) throw this.bad("That code is not right. Check the email and try again.");
    const used = await this.store.tenantTx(SIGNUP_SCOPE, (tx) => tx`UPDATE identity.demo_contacts SET verified_at = ${now}
      WHERE tenant_id = ${SIGNUP_SCOPE} AND contact_id = ${id} AND verified_at IS NULL RETURNING contact_id`);
    if (!used.length) throw this.bad("That code was already used. Ask for a new one.");
    const open = (column: Parameters<typeof demoContactCtx>[0]) => keys.openText(r[column], demoContactCtx(column, id));
    return { name: open("name"), email: open("email"), phone: open("phone"), organisation: open("organisation"), workspace: r.workspace };
  }

  /** Requests whose code was never entered are deleted: an address nobody proved is not kept. */
  async purgeExpired(): Promise<number> {
    return this.store.tenantTx(SIGNUP_SCOPE, async (tx) => (await tx`DELETE FROM identity.demo_contacts
      WHERE tenant_id = ${SIGNUP_SCOPE} AND verified_at IS NULL AND expires_at <= ${new Date(this.host.now())}`).count);
  }
}
