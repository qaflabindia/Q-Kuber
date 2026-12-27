/**
 * The Tally connector's identity (CN3/CN4, S3). The connector runs on the customer's Tally PC and only ever calls out. A person who
 * manages the project issues a one-time pairing code; the connector generates an Ed25519 keypair locally and sends only the public
 * half with the code. Nothing secret is returned: from then on every call is signed with the private key, which never leaves the PC.
 * A lost PC is handled by revoking the connector here; a revoked connector's calls are refused at once.
 *
 * What a signed call covers (so a captured request cannot be replayed, redirected or altered):
 *   "KCN1\n" METHOD "\n" path-with-query "\n" timestamp-ms "\n" nonce "\n" sha256-hex(body)
 */
import { createHash, createPublicKey, randomBytes, randomUUID, verify, type KeyObject } from "node:crypto";
import type { Migration } from "./service.ts";
import { connectorNameCtx } from "./migrations.ts";
import { MigrationError } from "./types.ts";

export const CONNECTOR_SKEW_MS = 5 * 60 * 1000;
const CODE_TTL_MS = 24 * 3600 * 1000;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
export const connectorSigningString = (r: { method: string; path: string; timestamp: string; nonce: string; body: Buffer | string | null | undefined }) =>
  `KCN1\n${r.method.toUpperCase()}\n${r.path}\n${r.timestamp}\n${r.nonce}\n${createHash("sha256").update(r.body ?? "").digest("hex")}`;

/** A raw 32-byte Ed25519 public key as a Node key. */
const ed25519 = (raw: Buffer): KeyObject => {
  if (raw.length !== 32) throw new MigrationError("bad_key", "the connector's public key must be a raw 32-byte Ed25519 key", 400);
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") }, format: "jwk" });
};

/** What the connector reports about itself and the Tally it reads (its own account, never a secret). */
export interface ConnectorStatus { state: "idle" | "syncing" | "waiting" | "error"; tallyVersion?: string; company?: string; lastAlterId?: number; lastSyncAt?: string;
  filesSent?: number; error?: string; connectorVersion?: string }
export interface ConnectorView { connectorId: string; projectId: string; name: string; createdAt: string; lastSeenAt: string | null; revokedAt: string | null; status: ConnectorStatus | null; statusAt: string | null;
  /** Active but silent for more than 36 hours (never heard from, counted from pairing): the customer's PC may be off or Tally closed. */ late: boolean }

export class Connectors {
  constructor(private m: Migration) {}

  /** A one-time code for the connector of this project. Only its hash is kept; shown once. */
  async issueCode(tenant: string, principal: string, projectId: string) {
    const code = `KC-${randomBytes(15).toString("base64url")}`;
    const expiresAt = await this.m.d.store.tenantTx(tenant, async (tx) => {
      const p = await this.m.manageable(tenant, principal, projectId, tx);
      if (p.sourceSystem !== "tally") throw new MigrationError("not_tally", "a connector is for a Tally project", 409);
      const [r] = await tx<{ expires_at: string }[]>`INSERT INTO migration.connector_codes (tenant_id, code_hash, project_id, created_by, expires_at)
        VALUES (${tenant}, ${sha(code)}, ${projectId}, ${principal}, now() + ${CODE_TTL_MS / 1000} * interval '1 second') RETURNING expires_at::text`;
      return r!.expires_at;
    });
    return { code, expiresAt };
  }

  /** Exchange a code and a public key for a connector identity. Unauthenticated: the code is the credential. */
  async pair(tenant: string, i: { code: string; publicKey: Buffer; name: string }) {
    ed25519(i.publicKey);
    const name = i.name.trim().slice(0, 80) || "Tally PC";
    const keys = await this.m.d.store.keys(tenant);
    const connectorId = randomUUID().replace(/-/g, "");
    return this.m.d.store.tenantTx(tenant, async (tx) => {
      const [c] = await tx<{ project_id: string; created_by: string }[]>`SELECT project_id, created_by FROM migration.connector_codes
        WHERE tenant_id = ${tenant} AND code_hash = ${sha(i.code)} AND used_at IS NULL AND expires_at > now() FOR UPDATE`;
      if (!c) throw new MigrationError("bad_code", "that pairing code is not valid, was used, or has expired", 403);
      const p = await this.m.project(tenant, c.project_id, tx);
      if (!p || p.status !== "open") throw new MigrationError("bad_code", "that pairing code is not valid, was used, or has expired", 403);
      await tx`UPDATE migration.connector_codes SET used_at = now() WHERE tenant_id = ${tenant} AND code_hash = ${sha(i.code)}`;
      await tx`INSERT INTO migration.connectors (tenant_id, connector_id, project_id, public_key, name, created_by)
        VALUES (${tenant}, ${connectorId}, ${p.projectId}, ${i.publicKey}, ${keys.seal(name, connectorNameCtx(connectorId))}, ${c.created_by})`;
      await this.m.append(tx, tenant, p.projectId, [{ type: "MigrationConnectorPaired", data: { projectId: p.projectId, connectorId, name } }], `system:connector-${connectorId}`);
      return { connectorId, projectId: p.projectId, bookId: p.bookId, cutoff: p.cutoff };
    });
  }

  async list(tenant: string, projectId: string): Promise<ConnectorView[]> {
    const keys = await this.m.d.store.keys(tenant);
    const rows = await this.m.d.store.tenantTx(tenant, (tx) => tx<{ connector_id: string; project_id: string; name: string; created_at: string; last_seen_at: string | null; revoked_at: string | null; status: ConnectorStatus | null; status_at: string | null; late: boolean }[]>`
      SELECT connector_id, project_id, name, created_at::text, last_seen_at::text, revoked_at::text, status, status_at::text,
        (revoked_at IS NULL AND coalesce(last_seen_at, created_at) < now() - interval '36 hours') AS late FROM migration.connectors
      WHERE tenant_id = ${tenant} AND project_id = ${projectId} ORDER BY created_at`);
    return rows.map((r) => ({ connectorId: r.connector_id, projectId: r.project_id, name: keys.openText(r.name, connectorNameCtx(r.connector_id)), createdAt: r.created_at, lastSeenAt: r.last_seen_at, revokedAt: r.revoked_at, status: r.status, statusAt: r.status_at, late: r.late }));
  }

  /** The connector's own report: what state it is in, the Tally it reads, how far it has read. Replaces the previous one. */
  async report(tenant: string, connectorId: string, s: ConnectorStatus) {
    const clean: ConnectorStatus = { state: s.state, ...(s.tallyVersion ? { tallyVersion: s.tallyVersion.slice(0, 40) } : {}), ...(s.company ? { company: s.company.slice(0, 120) } : {}),
      ...(s.lastAlterId !== undefined ? { lastAlterId: s.lastAlterId } : {}), ...(s.lastSyncAt ? { lastSyncAt: s.lastSyncAt } : {}), ...(s.filesSent !== undefined ? { filesSent: s.filesSent } : {}),
      ...(s.error ? { error: s.error.slice(0, 500) } : {}), ...(s.connectorVersion ? { connectorVersion: s.connectorVersion.slice(0, 40) } : {}) };
    await this.m.d.store.tenantTx(tenant, (tx) => tx`UPDATE migration.connectors SET status = ${tx.json(clean as never)}, status_at = now() WHERE tenant_id = ${tenant} AND connector_id = ${connectorId} AND revoked_at IS NULL`);
    return { ok: true };
  }

  async revoke(tenant: string, principal: string, projectId: string, connectorId: string) {
    return this.m.d.store.tenantTx(tenant, async (tx) => {
      await this.m.manageable(tenant, principal, projectId, tx);
      const r = await tx`UPDATE migration.connectors SET revoked_at = now(), revoked_by = ${principal}
        WHERE tenant_id = ${tenant} AND project_id = ${projectId} AND connector_id = ${connectorId} AND revoked_at IS NULL RETURNING connector_id`;
      if (!r.length) throw new MigrationError("no_connector", `no active connector ${connectorId} in project ${projectId}`, 404);
      await this.m.append(tx, tenant, projectId, [{ type: "MigrationConnectorRevoked", data: { projectId, connectorId } }], principal);
      return { connectorId, revoked: true };
    });
  }

  /**
   * Check a signed call from a connector (everything but the replay check, which the caller does with its shared store).
   * Returns the connector's project. Throws MigrationError 401 with one message whatever was wrong, so a caller learns nothing about which ids exist.
   */
  async authenticate(tenant: string, r: { connectorId: string | undefined; timestamp: string | undefined; nonce: string | undefined; signature: string | undefined;
    method: string; path: string; body: Buffer | null | undefined; now?: number }) {
    const fail = () => new MigrationError("unauthenticated", "the connector's signature is not valid", 401);
    const { connectorId, timestamp, nonce, signature } = r;
    if (!connectorId || !timestamp || !nonce || !signature || !/^\d{10,16}$/.test(timestamp) || nonce.length < 16 || nonce.length > 64) throw fail();
    const now = r.now ?? Date.now(), ts = Number(timestamp);
    if (Math.abs(now - ts) > CONNECTOR_SKEW_MS) throw new MigrationError("unauthenticated", "the connector's clock is more than 5 minutes from the server's: correct the PC's time", 401);
    const [row] = await this.m.d.store.tenantTx(tenant, (tx) => tx<{ project_id: string; public_key: Buffer }[]>`
      SELECT project_id, public_key FROM migration.connectors WHERE tenant_id = ${tenant} AND connector_id = ${connectorId} AND revoked_at IS NULL`);
    if (!row) throw fail();
    let ok = false;
    try { ok = verify(null, Buffer.from(connectorSigningString({ method: r.method, path: r.path, timestamp, nonce, body: r.body })), ed25519(row.public_key), Buffer.from(signature, "base64url")); } catch { ok = false; }
    if (!ok) throw fail();
    await this.m.d.store.tenantTx(tenant, (tx) => tx`UPDATE migration.connectors SET last_seen_at = now() WHERE tenant_id = ${tenant} AND connector_id = ${connectorId}`);
    return { connectorId, projectId: row.project_id };
  }
}
