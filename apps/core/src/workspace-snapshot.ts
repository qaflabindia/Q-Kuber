/**
 * ORG-13 Workspace snapshot, export and restore (laksh, 28 November 2026: "data backup, export and import to the
 * tenant admin ... a timestamped snapshot ... standard compression"; restore model A, point in time, chosen the same day).
 *
 * A snapshot is every row the workspace owns (each table with a tenant_id, found in the catalog so a new table is
 * included without a code change), read in one REPEATABLE READ transaction scoped to the tenant by row-level security.
 *
 * File: kuber-<tenant>-<yyyymmddThhmmssZ>.kbs, a standard tar with two entries:
 *   manifest.json     readable: tenant, UTC time, schema (migration ids), event head, per-table row counts, columns and
 *                     SHA-256, data-key versions in use, what was left out. HMAC-SHA256 under a key derived from the
 *                     workspace's index key, so it cannot be edited unnoticed.
 *   data.tar.gz.enc   a standard tar.gz of one NDJSON file per table, encrypted with AES-256-GCM in 1 MiB chunks under a
 *                     key derived from the workspace's index key and the snapshot id (TenantKeys.deriveKey). Sealed
 *                     columns stay the ciphertext they are in the database. Only this workspace's keys open the file,
 *                     and crypto-shredding the workspace makes every exported copy unreadable too.
 *
 * Left out, and never changed by a restore (current security state): keys, members and how they sign in, the
 * licence, stored credentials, guest shares, delegations and the kill switches (SNAPSHOT_EXCLUDED, SNAPSHOT_KEPT_COLUMNS).
 * The workspace's identity stream (<tenant>/identity), the audit of that state, is never rolled back either.
 *
 * Restore (point in time): verify everything first (manifest MAC, tenant, checksums, row tenants, schema, key
 * versions, event history, the typed phrase, a fresh passkey); take a pinned pre-restore snapshot; then in one
 * transaction holding the tenant's restore fence (every append waits on it): backup.apply_restore (SECURITY DEFINER,
 * the only path with DELETE) clears the tenant's rows and rolls back the events not in the snapshot, recording each
 * in backup.restore_removed (the anchor check reads it); the snapshot's rows and any missing events are inserted.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import type { TransactionSql } from "postgres";
import { STEP_UP_MAX_AGE_MS, stepUpFresh } from "@kuber/auth";
import type { TenantKeys } from "@kuber/crypto";
import { restoreFenceKey, type EventStore, type Migration } from "@kuber/eventstore";
import { IdentityError, identityStream } from "@kuber/identity";

export const SNAPSHOT_FORMAT = "kuber-workspace-snapshot/1";
/** Manual and imported snapshots kept per workspace; older ones are deleted when a new one is stored. */
export const SNAPSHOT_KEEP = 10;
/** A pre-restore snapshot cannot be deleted (nor counted out by SNAPSHOT_KEEP) for this long. */
export const PRE_RESTORE_PIN_DAYS = 30;
export const MAX_SNAPSHOT_BYTES = 512 * 1024 * 1024;
/** Uploads arrive in chunks, so no request body is larger than the web tier's limit. */
export const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;
const RESTORE_TIMEOUT_MS = 60 * 60_000;

/** Current security state: never exported, never changed by a restore. The reason is shown in the manifest. */
export const SNAPSHOT_EXCLUDED: Record<string, string> = {
  "keys.tenant_keys": "wrapped data keys", "keys.shredded": "erasure tombstones",
  "identity.blog_posts": "cross-workspace publication and moderation decisions",
  "identity.members": "who may sign in", "identity.credentials": "passkeys", "identity.devices": "paired devices",
  "identity.device_pairing_codes": "pairing codes", "identity.device_web_handoffs": "device sign-in hand-offs",
  "identity.sessions": "web sessions", "identity.enrolments": "invitation codes", "identity.email_verifications": "email confirmation links",
  "identity.member_emails": "recovery email addresses", "identity.signing_requests": "pending passkey signatures",
  "identity.email_directory": "sign-up email index", "identity.signup_requests": "sign-up links",
  "identity.demo_contacts": "demo visitors' contact details, the platform's own",
  "identity.licences": "seats, set by the platform operator",
  "identity.tenant_keys": "stored service keys", "identity.integrations": "provider settings and secrets",
  "identity.connector_credentials": "connector credentials",
  "identity.shares": "guest access", "identity.delegations": "delegated approval authority", "identity.autonomy_switches": "kill switches",
  "es.anchor_batches": "ledger anchors vouch for history", "es.anchor_leaves": "ledger anchors vouch for history",
  "es.gasti_receipts": "trust receipts on the ledger vouch for history, rolled-back events included",
  "es.gasti_identities": "agent signing identities",
  "backup.snapshots": "snapshots themselves", "backup.upload_chunks": "uploads in progress",
  "backup.restores": "restore records", "backup.restore_removed": "rolled-back event record",
};
/** Derived or operational: not exported; restore clears the tenant's rows (es.outbox: only those of rolled-back events). */
export const SNAPSHOT_CLEARED = ["es.outbox", "es.snapshots", "es.dead_letters", "es.verify_checkpoints"];
/** Columns left out of the export and kept as they are by a restore (single-row-per-tenant tables only). */
export const SNAPSHOT_KEPT_COLUMNS: Record<string, string[]> = { "identity.settings": ["anthropic_api_key"] };
/** Handled by the event steps, not as a plain table. */
const EVENTS = "es.events", INBOX = "es.inbox";
const NAME = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/;
const COLUMN = /^[a-z_][a-z0-9_]*$/;

const denySql = () => Object.keys(SNAPSHOT_EXCLUDED).map((t) => `'${t}'`).join(", ");

export const SNAPSHOT_MIGRATIONS: Migration[] = [{
  id: "backup-001-workspace-snapshots",
  sql: `
CREATE SCHEMA IF NOT EXISTS backup;
CREATE TABLE backup.snapshots (
  snapshot_id     UUID PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('manual', 'pre-restore', 'imported')),
  taken_at        TIMESTAMPTZ NOT NULL,
  taken_by        TEXT NOT NULL,
  stored_by       TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  bytes           BIGINT NOT NULL CHECK (bytes > 0),
  row_count       BIGINT NOT NULL,
  table_count     INTEGER NOT NULL,
  manifest        JSONB NOT NULL,
  manifest_sha256 TEXT NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  file            BYTEA NOT NULL,
  pinned_until    TIMESTAMPTZ
);
CREATE INDEX snapshots_tenant ON backup.snapshots (tenant_id, created_at DESC);
CREATE TABLE backup.upload_chunks (
  upload_id  UUID NOT NULL,
  tenant_id  TEXT NOT NULL,
  seq        INTEGER NOT NULL CHECK (seq >= 0),
  data       BYTEA NOT NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (upload_id, seq)
);
CREATE TABLE backup.restores (
  restore_id        UUID PRIMARY KEY,
  tenant_id         TEXT NOT NULL,
  snapshot_id       UUID NOT NULL,
  pre_snapshot_id   UUID NOT NULL,
  taken_at          TIMESTAMPTZ NOT NULL,
  manifest_sha256   TEXT NOT NULL,
  restored_by       TEXT NOT NULL,
  state             TEXT NOT NULL CHECK (state IN ('running', 'applied', 'done')),
  started_at        TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  finished_at       TIMESTAMPTZ,
  removed_events    INTEGER,
  reinserted_events INTEGER,
  tables            JSONB
);
CREATE TABLE backup.restore_removed (
  restore_id      UUID NOT NULL,
  tenant_id       TEXT NOT NULL,
  global_position BIGINT NOT NULL,
  event_id        UUID NOT NULL,
  stream_id       TEXT NOT NULL,
  stream_version  INTEGER NOT NULL,
  link            TEXT,
  digest          TEXT,
  PRIMARY KEY (restore_id, global_position)
);
CREATE INDEX restore_removed_stream ON backup.restore_removed (stream_id, stream_version);
DO $$
DECLARE t text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuber_system_scope') THEN CREATE ROLE kuber_system_scope NOLOGIN; END IF;
  FOREACH t IN ARRAY ARRAY['snapshots', 'upload_chunks', 'restores', 'restore_removed'] LOOP
    EXECUTE format('ALTER TABLE backup.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE backup.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON backup.%I USING (tenant_id = current_setting('kuber.tenant', true)) WITH CHECK (tenant_id = current_setting('kuber.tenant', true))$p$, t);
    EXECUTE format('CREATE POLICY system_scope ON backup.%I TO kuber_system_scope USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

-- Events stay facts. Besides the maintenance reseal (unchanged from es-002), the one permitted delete is a workspace
-- restore: run by backup.apply_restore (owner, SECURITY DEFINER) with kuber.maintenance = 'restore', only for the
-- tenant it names and never in that tenant's identity stream. The application role has no DELETE on es.events.
CREATE OR REPLACE FUNCTION es.guard_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND current_setting('kuber.maintenance', true) = 'reseal'
     AND NEW.global_position = OLD.global_position AND NEW.event_id = OLD.event_id
     AND NEW.tenant_id = OLD.tenant_id AND NEW.stream_id = OLD.stream_id AND NEW.stream_version = OLD.stream_version
     AND NEW.type = OLD.type AND NEW.schema_version = OLD.schema_version AND NEW.module = OLD.module
     AND NEW.meta = OLD.meta AND NEW.recorded_at IS NOT DISTINCT FROM OLD.recorded_at
     AND (OLD.digest IS NULL OR NEW.digest = OLD.digest) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' AND current_setting('kuber.maintenance', true) = 'restore'
     AND OLD.tenant_id = current_setting('kuber.restore_tenant', true)
     AND OLD.stream_id <> OLD.tenant_id || '/identity' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'es.events is append-only';
END $$;

-- The only deletes a restore makes, for one tenant, inside the restore's own transaction, for a restore recorded as
-- running (by the core, after the passkey step-up and the typed confirmation). Runs once per restore.
CREATE FUNCTION backup.apply_restore(p_tenant TEXT, p_restore UUID, p_tables TEXT[], p_positions BIGINT[]) RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE t TEXT; n INTEGER;
BEGIN
  IF p_tenant IS NULL OR current_setting('kuber.tenant', true) IS DISTINCT FROM p_tenant THEN
    RAISE EXCEPTION 'restore: this transaction is not scoped to workspace %', p_tenant;
  END IF;
  UPDATE backup.restores SET state = 'applied'
    WHERE restore_id = p_restore AND tenant_id = p_tenant AND state = 'running' AND started_at > clock_timestamp() - interval '1 hour';
  IF NOT FOUND THEN RAISE EXCEPTION 'restore: % is not a running restore of workspace %', p_restore, p_tenant; END IF;
  FOREACH t IN ARRAY coalesce(p_tables, '{}'::text[]) LOOP
    IF t !~ '^[a-z_][a-z0-9_]*\\.[a-z_][a-z0-9_]*$' OR t IN (${denySql()})
       OR t LIKE 'keys.%' OR t LIKE 'backup.%' OR t LIKE 'pg\\_%' OR t LIKE 'information\\_schema.%' OR (t LIKE 'es.%' AND t <> 'es.commands')
       OR NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid
                      WHERE s.nspname = split_part(t, '.', 1) AND c.relname = split_part(t, '.', 2) AND c.relkind = 'r' AND c.relpersistence = 'p'
                        AND a.attname = 'tenant_id' AND NOT a.attisdropped) THEN
      RAISE EXCEPTION 'restore: % may not be replaced by a restore', t;
    END IF;
    EXECUTE format('DELETE FROM %I.%I WHERE tenant_id = $1', split_part(t, '.', 1), split_part(t, '.', 2)) USING p_tenant;
  END LOOP;
  IF EXISTS (SELECT 1 FROM es.events WHERE global_position = ANY(p_positions)
             AND (tenant_id <> p_tenant OR stream_id = p_tenant || '/identity')) THEN
    RAISE EXCEPTION 'restore: an event outside workspace %''s rollable history was named', p_tenant;
  END IF;
  INSERT INTO backup.restore_removed (restore_id, tenant_id, global_position, event_id, stream_id, stream_version, link, digest)
    SELECT p_restore, tenant_id, global_position, event_id, stream_id, stream_version, link, digest
    FROM es.events WHERE global_position = ANY(p_positions);
  DELETE FROM es.inbox i USING es.events e
    WHERE i.event_id = e.event_id AND e.tenant_id = p_tenant AND e.stream_id <> p_tenant || '/identity';
  DELETE FROM es.outbox WHERE global_position = ANY(p_positions);
  PERFORM set_config('kuber.maintenance', 'restore', true);
  PERFORM set_config('kuber.restore_tenant', p_tenant, true);
  DELETE FROM es.events WHERE global_position = ANY(p_positions);
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM set_config('kuber.maintenance', '', true);
  PERFORM set_config('kuber.restore_tenant', '', true);
  DELETE FROM es.snapshots WHERE tenant_id = p_tenant;
  DELETE FROM es.verify_checkpoints WHERE tenant_id = p_tenant;
  DELETE FROM es.dead_letters WHERE tenant_id = p_tenant;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION backup.apply_restore(TEXT, UUID, TEXT[], BIGINT[]) FROM PUBLIC;`,
}];

/** What migrateCell grants the application and system roles beyond appGrants. */
export const snapshotGrants = (role: string) => `
GRANT DELETE ON backup.snapshots, backup.upload_chunks TO ${role};
GRANT EXECUTE ON FUNCTION backup.apply_restore(TEXT, UUID, TEXT[], BIGINT[]) TO ${role};`;

// ---------------------------------------------------------------- file format

export interface SnapshotTable { name: string; rows: number; bytes: number; sha256: string; columns: string[] }
export interface SnapshotManifest {
  format: string; snapshotId: string; tenant: string; takenAt: string; takenBy: string; kind: "manual" | "pre-restore";
  schema: { migrations: string[]; fingerprint: string };
  eventHead: { position: string; eventId: string | null; link: string | null; events: number };
  tables: SnapshotTable[];
  excluded: Record<string, string>; keptColumns: Record<string, string[]>; cleared: string[];
  dataKeyVersions: number[];
  data: { bytes: number; sha256: string; encryption: string };
  mac: string;
}

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
/** JSON with sorted keys: the bytes the manifest MAC covers. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
const macKey = (keys: TenantKeys) => keys.deriveKey("workspace-snapshot-manifest", keys.tenant);
const dataKey = (keys: TenantKeys, snapshotId: string) => keys.deriveKey("workspace-snapshot", `${keys.tenant}|${snapshotId}`);
export const manifestMac = (keys: TenantKeys, m: Omit<SnapshotManifest, "mac"> | SnapshotManifest) =>
  createHmac("sha256", macKey(keys)).update(canonicalJson({ ...m, mac: undefined })).digest("hex");
export const manifestDigest = (m: SnapshotManifest) => sha256(canonicalJson(m));
/** The phrase an administrator types to confirm a restore. */
export const restorePhrase = (m: Pick<SnapshotManifest, "tenant" | "takenAt">) => `RESTORE ${m.tenant} ${m.takenAt.slice(0, 19).replace("T", " ")}`;
export const snapshotFileName = (m: Pick<SnapshotManifest, "tenant" | "takenAt">) =>
  `kuber-${m.tenant}-${m.takenAt.slice(0, 19).replace(/[-:]/g, "")}Z.kbs`;

// ustar (POSIX tar), the subset this format needs: regular files, names up to 100 bytes.
const BLOCK = 512;
export function tarPack(entries: { name: string; data: Buffer }[], mtime = 0): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    if (Buffer.byteLength(e.name) > 100) throw new Error(`tar: name too long: ${e.name}`);
    const h = Buffer.alloc(BLOCK);
    h.write(e.name, 0, "utf8");
    h.write("0000600\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
    h.write(e.data.length.toString(8).padStart(11, "0") + "\0", 124);
    h.write(Math.floor(mtime / 1000).toString(8).padStart(11, "0") + "\0", 136);
    h.write("        ", 148); h.write("0", 156); h.write("ustar\0", 257); h.write("00", 263);
    let sum = 0; for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    parts.push(h, e.data, Buffer.alloc((BLOCK - (e.data.length % BLOCK)) % BLOCK));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}
export function tarUnpack(buf: Buffer): { name: string; data: Buffer }[] {
  const out: { name: string; data: Buffer }[] = [];
  let off = 0;
  while (off + BLOCK <= buf.length) {
    const h = buf.subarray(off, off + BLOCK);
    if (h.every((b) => b === 0)) return out;
    let sum = 0; for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
    if (parseInt(h.toString("ascii", 148, 156).replace(/[\0 ]/g, ""), 8) !== sum) throw new Error("tar: header checksum mismatch");
    const name = h.toString("utf8", 0, 100).replace(/\0.*$/s, "");
    const size = parseInt(h.toString("ascii", 124, 136).replace(/[\0 ]/g, ""), 8);
    const type = String.fromCharCode(h[156]!);
    if (!Number.isFinite(size) || size < 0 || off + BLOCK + size > buf.length) throw new Error("tar: truncated entry");
    if (type === "0" || type === "\0") out.push({ name, data: Buffer.from(buf.subarray(off + BLOCK, off + BLOCK + size)) });
    off += BLOCK + size + ((BLOCK - (size % BLOCK)) % BLOCK);
  }
  throw new Error("tar: no end-of-archive marker");
}

// Chunked AES-256-GCM: MAGIC ‖ noncePrefix(7) ‖ { u32 length ‖ ciphertext ‖ tag }*. Nonce = prefix ‖ counter(u32) ‖ last(1);
// the additional data binds the header and snapshot id, so reordered, truncated, appended or swapped chunks fail.
const MAGIC = Buffer.from("KUBERWS1"), CHUNK = 1 << 20, TAG = 16;
const nonceFor = (prefix: Buffer, i: number, last: boolean) => { const n = Buffer.alloc(12); prefix.copy(n); n.writeUInt32BE(i, 7); n[11] = last ? 1 : 0; return n; };
export function encryptData(key: Buffer, snapshotId: string, plain: Buffer): Buffer {
  const prefix = randomBytes(7), header = Buffer.concat([MAGIC, prefix]);
  const aad = createHash("sha256").update(header).update(snapshotId).digest();
  const parts: Buffer[] = [header];
  const count = Math.max(1, Math.ceil(plain.length / CHUNK));
  for (let i = 0; i < count; i++) {
    const c = createCipheriv("aes-256-gcm", key, nonceFor(prefix, i, i === count - 1)); c.setAAD(aad);
    const ct = Buffer.concat([c.update(plain.subarray(i * CHUNK, (i + 1) * CHUNK)), c.final(), c.getAuthTag()]);
    const len = Buffer.alloc(4); len.writeUInt32BE(ct.length);
    parts.push(len, ct);
  }
  return Buffer.concat(parts);
}
export function decryptData(key: Buffer, snapshotId: string, enc: Buffer): Buffer {
  if (enc.length < 15 || !enc.subarray(0, 8).equals(MAGIC)) throw new Error("not a workspace snapshot data stream");
  const header = enc.subarray(0, 15), prefix = header.subarray(8);
  const aad = createHash("sha256").update(header).update(snapshotId).digest();
  const out: Buffer[] = [];
  let off = 15, i = 0;
  while (off < enc.length) {
    if (off + 4 > enc.length) throw new Error("truncated");
    const len = enc.readUInt32BE(off); off += 4;
    if (len < TAG || off + len > enc.length) throw new Error("truncated");
    const last = off + len === enc.length;
    const d = createDecipheriv("aes-256-gcm", key, nonceFor(prefix, i++, last)); d.setAAD(aad);
    d.setAuthTag(enc.subarray(off + len - TAG, off + len));
    out.push(d.update(enc.subarray(off, off + len - TAG)), d.final());
    off += len;
  }
  if (i === 0) throw new Error("truncated");
  return Buffer.concat(out);
}

/** A parsed, fully verified snapshot file: its manifest and every table's NDJSON lines. */
export interface OpenedSnapshot { manifest: SnapshotManifest; manifestSha256: string; tables: Map<string, string[]>; bytes: number }

const refuse = (code: string, message: string, status = 422) => new IdentityError(code, message, status);

/**
 * Open and verify a snapshot file for `keys.tenant`: archive layout, manifest MAC and tenant, data checksum, decryption,
 * every table's checksum and row count, and the tenant of every row. Schema and history are checked by restore.
 */
export function openSnapshot(file: Buffer, keys: TenantKeys): OpenedSnapshot {
  let entries: { name: string; data: Buffer }[];
  try { entries = tarUnpack(file); } catch { throw refuse("snapshot_invalid", "This file is not a Q-Kuber workspace snapshot (it is not a readable archive)."); }
  const mEntry = entries.find((e) => e.name === "manifest.json"), dEntry = entries.find((e) => e.name === "data.tar.gz.enc");
  if (!mEntry || !dEntry || entries.length !== 2) throw refuse("snapshot_invalid", "This file is not a Q-Kuber workspace snapshot (manifest or data missing).");
  let m: SnapshotManifest;
  try { m = JSON.parse(mEntry.data.toString("utf8")) as SnapshotManifest; } catch { throw refuse("snapshot_invalid", "The snapshot's manifest is not readable."); }
  if (m?.format !== SNAPSHOT_FORMAT) throw refuse("snapshot_format", `This snapshot's format (${String(m?.format)}) is not one this version of Q-Kuber reads (${SNAPSHOT_FORMAT}).`);
  if (m.tenant !== keys.tenant) throw refuse("snapshot_other_workspace", `This snapshot belongs to workspace ${m.tenant}; it cannot be restored into ${keys.tenant}.`);
  const mac = typeof m.mac === "string" && /^[0-9a-f]{64}$/.test(m.mac) ? Buffer.from(m.mac, "hex") : Buffer.alloc(32);
  if (!timingSafeEqual(mac, Buffer.from(manifestMac(keys, m), "hex")))
    throw refuse("snapshot_tampered", "The snapshot's manifest does not verify with this workspace's keys: it was changed, or it was not made by this workspace.");
  if (dEntry.data.length !== m.data.bytes || sha256(dEntry.data) !== m.data.sha256) throw refuse("snapshot_corrupt", "The snapshot's data does not match its manifest checksum (the file is damaged or incomplete).");
  let inner: Buffer;
  try { inner = gunzipSync(decryptData(dataKey(keys, m.snapshotId), m.snapshotId, dEntry.data)); }
  catch { throw refuse("snapshot_corrupt", "The snapshot's data could not be decrypted with this workspace's keys."); }
  const files = new Map(tarUnpack(inner).map((e) => [e.name, e.data]));
  const tables = new Map<string, string[]>();
  for (const t of m.tables) {
    if (!NAME.test(t.name) || !t.columns.every((c) => COLUMN.test(c))) throw refuse("snapshot_invalid", `The snapshot names an invalid table (${t.name}).`);
    const data = files.get(`${t.name}.ndjson`);
    if (!data || data.length !== t.bytes || sha256(data) !== t.sha256) throw refuse("snapshot_corrupt", `Table ${t.name} does not match its checksum in the manifest.`);
    const lines = data.length ? data.toString("utf8").split("\n").filter((l) => l.length) : [];
    if (lines.length !== t.rows) throw refuse("snapshot_corrupt", `Table ${t.name} has ${lines.length} rows; the manifest says ${t.rows}.`);
    if (t.name !== INBOX) for (const l of lines) {
      if ((JSON.parse(l) as { tenant_id?: unknown }).tenant_id !== keys.tenant) throw refuse("snapshot_other_workspace", `Table ${t.name} holds a row of another workspace; nothing was restored.`);
    }
    tables.set(t.name, lines);
  }
  if (files.size !== m.tables.length) throw refuse("snapshot_invalid", "The snapshot's data holds files its manifest does not list.");
  return { manifest: m, manifestSha256: manifestDigest(m), tables, bytes: file.length };
}

// ---------------------------------------------------------------- service

export interface SnapshotView {
  snapshotId: string; kind: "manual" | "pre-restore" | "imported"; takenAt: string; takenBy: string; storedBy: string; createdAt: string;
  bytes: number; rows: number; tables: number; pinnedUntil: string | null; fileName: string; restorePhrase: string;
}
export interface RestoreResult {
  restoreId: string; snapshotId: string; preRestoreSnapshotId: string; removedEvents: number; reinsertedEvents: number;
  tables: Record<string, number>; rows: number;
}
interface Row { snapshot_id: string; kind: SnapshotView["kind"]; taken_at: Date; taken_by: string; stored_by: string; created_at: Date; bytes: string;
  row_count: string; table_count: number; pinned_until: Date | null; manifest: SnapshotManifest }

export class WorkspaceSnapshots {
  /**
   * `onRestored` runs after a restore commits: in-process caches that fold a tenant's streams forward (the GL's book
   * states, the rates table) must forget the tenant, because its history now ends earlier than they have seen.
   */
  constructor(private readonly store: EventStore, private readonly now: () => number = Date.now,
              private readonly onRestored: (tenant: string) => void = () => {}) {}

  private stepUp(principal: string, stepUpAt: number | undefined, what: string) {
    if (!stepUpFresh({ principal, su: stepUpAt }, this.now(), STEP_UP_MAX_AGE_MS))
      throw new IdentityError("step_up_required", `Confirm with your passkey before ${what}`, 403);
  }

  private async audit(tx: TransactionSql, tenant: string, by: string, type: string, data: Record<string, unknown>) {
    await this.store.append("identity", tenant, { streamId: identityStream(tenant), expected: "any", events: [{ type, data } as never] }, { principal: by }, tx);
  }

  private view(r: Row): SnapshotView {
    return { snapshotId: r.snapshot_id, kind: r.kind, takenAt: r.taken_at.toISOString(), takenBy: r.taken_by, storedBy: r.stored_by,
      createdAt: r.created_at.toISOString(), bytes: Number(r.bytes), rows: Number(r.row_count), tables: r.table_count,
      pinnedUntil: r.pinned_until?.toISOString() ?? null, fileName: snapshotFileName(r.manifest), restorePhrase: restorePhrase(r.manifest) };
  }

  async list(tenant: string): Promise<SnapshotView[]> {
    const rows = await this.store.tenantTx(tenant, (tx) => tx<Row[]>`
      SELECT snapshot_id, kind, taken_at, taken_by, stored_by, created_at, bytes, row_count, table_count, pinned_until, manifest
      FROM backup.snapshots WHERE tenant_id = ${tenant} ORDER BY created_at DESC`);
    return rows.map((r) => this.view(r));
  }

  /** The workspace's tables in the catalog: every base table with a tenant_id, less the excluded ones, parents first. */
  private async tables(tx: TransactionSql): Promise<string[]> {
    const all = (await tx<{ t: string }[]>`
      SELECT s.nspname || '.' || c.relname AS t FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE c.relkind = 'r' AND c.relpersistence = 'p' AND a.attname = 'tenant_id' AND NOT a.attisdropped
        AND s.nspname NOT LIKE 'pg\\_%' AND s.nspname <> 'information_schema' ORDER BY 1`).map((r) => r.t);
    const included = all.filter((t) => !SNAPSHOT_EXCLUDED[t] && !SNAPSHOT_CLEARED.includes(t) && t !== EVENTS && NAME.test(t));
    const fks = await tx<{ child: string; parent: string }[]>`
      SELECT cs.nspname || '.' || c.relname AS child, ps.nspname || '.' || p.relname AS parent FROM pg_constraint k
      JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace cs ON cs.oid = c.relnamespace
      JOIN pg_class p ON p.oid = k.confrelid JOIN pg_namespace ps ON ps.oid = p.relnamespace WHERE k.contype = 'f'`;
    const set = new Set(included), out: string[] = [], seen = new Set<string>();
    const visit = (t: string, path: Set<string>) => {
      if (seen.has(t) || path.has(t)) return;
      path.add(t);
      for (const f of fks) if (f.child === t && f.parent !== t && set.has(f.parent)) visit(f.parent, path);
      seen.add(t); out.push(t);
    };
    for (const t of included) visit(t, new Set());
    return out;
  }

  private async columns(tx: TransactionSql, table: string): Promise<string[]> {
    const [schema, name] = table.split(".");
    return (await tx<{ c: string }[]>`SELECT a.attname AS c FROM pg_attribute a JOIN pg_class k ON k.oid = a.attrelid JOIN pg_namespace s ON s.oid = k.relnamespace
      WHERE s.nspname = ${schema!} AND k.relname = ${name!} AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`).map((r) => r.c);
  }

  /** Read the workspace into a snapshot file (one REPEATABLE READ transaction under row-level security). */
  private async build(tenant: string, by: string, kind: "manual" | "pre-restore"): Promise<{ file: Buffer; manifest: SnapshotManifest; rows: number }> {
    const keys = await this.store.keys(tenant);
    const snapshotId = randomUUID();
    return this.store.tenantTx(tenant, async (tx) => {
      const takenAt = new Date(this.now()).toISOString();
      const migrations = (await tx<{ id: string }[]>`SELECT id FROM public.schema_migrations ORDER BY id`).map((r) => r.id);
      const entries: { name: string; data: Buffer }[] = [];
      const tables: SnapshotTable[] = [];
      const versions = new Set<number>();
      const add = (name: string, lines: string[], columns: string[]) => {
        const data = Buffer.from(lines.length ? lines.join("\n") + "\n" : "", "utf8");
        for (const l of lines) for (const v of l.matchAll(/"kb1\.(\d+)\./g)) versions.add(Number(v[1]));
        entries.push({ name: `${name}.ndjson`, data });
        tables.push({ name, rows: lines.length, bytes: data.length, sha256: sha256(data), columns });
      };
      for (const table of await this.tables(tx)) {
        const kept = SNAPSHOT_KEPT_COLUMNS[table] ?? [];
        const columns = (await this.columns(tx, table)).filter((c) => !kept.includes(c));
        const rows = await tx.unsafe(`SELECT (to_jsonb(t) - $2::text[])::text AS j FROM ${table} t WHERE tenant_id = $1`, [tenant, kept] as never[]) as { j: string }[];
        add(table, rows.map((r) => r.j), columns);
      }
      const evCols = await this.columns(tx, EVENTS);
      const events = await tx<{ j: string }[]>`SELECT to_jsonb(e)::text AS j FROM es.events e WHERE tenant_id = ${tenant} ORDER BY global_position`;
      add(EVENTS, events.map((r) => r.j), evCols);
      const inbox = await tx<{ j: string }[]>`SELECT to_jsonb(i)::text AS j FROM es.inbox i JOIN es.events e ON e.event_id = i.event_id WHERE e.tenant_id = ${tenant}`;
      add(INBOX, inbox.map((r) => r.j), await this.columns(tx, INBOX));
      const [head] = await tx<{ p: string; event_id: string; link: string | null }[]>`
        SELECT global_position::text AS p, event_id, link FROM es.events WHERE tenant_id = ${tenant} ORDER BY global_position DESC LIMIT 1`;
      const plain = gzipSync(tarPack(entries, this.now()), { level: 6 });
      const enc = encryptData(dataKey(keys, snapshotId), snapshotId, plain);
      const unsigned: Omit<SnapshotManifest, "mac"> = {
        format: SNAPSHOT_FORMAT, snapshotId, tenant, takenAt, takenBy: by, kind,
        schema: { migrations, fingerprint: sha256(migrations.join("\n")) },
        eventHead: { position: head?.p ?? "0", eventId: head?.event_id ?? null, link: head?.link ?? null, events: events.length },
        tables, excluded: SNAPSHOT_EXCLUDED, keptColumns: SNAPSHOT_KEPT_COLUMNS, cleared: SNAPSHOT_CLEARED,
        dataKeyVersions: [...versions].sort((a, b) => a - b),
        data: { bytes: enc.length, sha256: sha256(enc), encryption: "AES-256-GCM, 1 MiB chunks, key derived from this workspace's index key and the snapshot id" },
      };
      const manifest: SnapshotManifest = { ...unsigned, mac: manifestMac(keys, unsigned) };
      const file = tarPack([{ name: "manifest.json", data: Buffer.from(JSON.stringify(manifest, null, 2)) }, { name: "data.tar.gz.enc", data: enc }], this.now());
      if (file.length > MAX_SNAPSHOT_BYTES) throw refuse("snapshot_too_large", `This workspace's snapshot is ${Math.round(file.length / 1048576)} MB, above the ${MAX_SNAPSHOT_BYTES / 1048576} MB limit; use the instance backup.`, 413);
      return { file, manifest, rows: tables.reduce((a, t) => a + t.rows, 0) };
    }, { isolation: "repeatable read" });
  }

  private async save(tx: TransactionSql, tenant: string, by: string, kind: SnapshotView["kind"], o: OpenedSnapshot | { manifest: SnapshotManifest; file: Buffer; rows: number }, file: Buffer) {
    const m = o.manifest, rows = "rows" in o ? o.rows : m.tables.reduce((a, t) => a + t.rows, 0);
    const pinned = kind === "pre-restore" ? new Date(this.now() + PRE_RESTORE_PIN_DAYS * 86_400_000) : null;
    await tx`INSERT INTO backup.snapshots (snapshot_id, tenant_id, kind, taken_at, taken_by, stored_by, bytes, row_count, table_count, manifest, manifest_sha256, file, pinned_until)
      VALUES (${kind === "imported" ? randomUUID() : m.snapshotId}, ${tenant}, ${kind}, ${m.takenAt}, ${m.takenBy}, ${by}, ${file.length}, ${rows}, ${m.tables.length},
              ${tx.json(m as never)}, ${manifestDigest(m)}, ${file}, ${pinned})`;
    // Keep the newest SNAPSHOT_KEEP manual and imported snapshots; pinned pre-restore snapshots are kept until their pin ends.
    await tx`DELETE FROM backup.snapshots WHERE tenant_id = ${tenant} AND snapshot_id IN (
      SELECT snapshot_id FROM backup.snapshots WHERE tenant_id = ${tenant} AND (pinned_until IS NULL OR pinned_until < now())
      ORDER BY created_at DESC OFFSET ${SNAPSHOT_KEEP})`;
  }

  /** Take a snapshot now (settings.manage, checked by the caller; fresh passkey: it is a full copy of the workspace). */
  async create(tenant: string, by: string, stepUpAt: number | undefined, kind: "manual" | "pre-restore" = "manual"): Promise<SnapshotView> {
    if (kind === "manual") this.stepUp(by, stepUpAt, "taking a copy of the workspace's data");
    const built = await this.build(tenant, by, kind);
    await this.store.tenantTx(tenant, async (tx) => {
      await this.save(tx, tenant, by, kind, built, built.file);
      await this.audit(tx, tenant, by, "WorkspaceSnapshotTaken", { snapshotId: built.manifest.snapshotId, kind, takenAt: built.manifest.takenAt,
        bytes: built.file.length, rows: built.rows, manifestSha256: manifestDigest(built.manifest) });
    });
    return (await this.list(tenant)).find((s) => s.snapshotId === built.manifest.snapshotId)!;
  }

  /** The file to download (fresh passkey). */
  async file(tenant: string, by: string, stepUpAt: number | undefined, snapshotId: string): Promise<{ file: Buffer; fileName: string; sha256: string }> {
    this.stepUp(by, stepUpAt, "downloading the workspace's data");
    return this.store.tenantTx(tenant, async (tx) => {
      const [r] = await tx<{ file: Buffer; manifest: SnapshotManifest }[]>`SELECT file, manifest FROM backup.snapshots WHERE tenant_id = ${tenant} AND snapshot_id = ${snapshotId}`;
      if (!r) throw refuse("not_found", "No such snapshot in this workspace.", 404);
      await this.audit(tx, tenant, by, "WorkspaceSnapshotDownloaded", { snapshotId, bytes: r.file.length });
      return { file: r.file, fileName: snapshotFileName(r.manifest), sha256: sha256(r.file) };
    });
  }

  async remove(tenant: string, by: string, stepUpAt: number | undefined, snapshotId: string): Promise<void> {
    this.stepUp(by, stepUpAt, "deleting a snapshot");
    await this.store.tenantTx(tenant, async (tx) => {
      const [r] = await tx<{ pinned_until: Date | null }[]>`SELECT pinned_until FROM backup.snapshots WHERE tenant_id = ${tenant} AND snapshot_id = ${snapshotId}`;
      if (!r) throw refuse("not_found", "No such snapshot in this workspace.", 404);
      if (r.pinned_until && r.pinned_until.getTime() > this.now())
        throw refuse("snapshot_pinned", `This snapshot was taken before a restore and is kept until ${r.pinned_until.toISOString().slice(0, 10)}.`, 409);
      await tx`DELETE FROM backup.snapshots WHERE tenant_id = ${tenant} AND snapshot_id = ${snapshotId}`;
      await this.audit(tx, tenant, by, "WorkspaceSnapshotDeleted", { snapshotId });
    });
  }

  // ---------------------------------------------------------------- import (chunked upload)

  async beginUpload(tenant: string, by: string, stepUpAt: number | undefined): Promise<{ uploadId: string; chunkBytes: number; maxBytes: number }> {
    this.stepUp(by, stepUpAt, "uploading a snapshot");
    await this.store.tenantTx(tenant, (tx) => tx`DELETE FROM backup.upload_chunks WHERE tenant_id = ${tenant} AND created_at < now() - interval '1 day'`);
    return { uploadId: randomUUID(), chunkBytes: UPLOAD_CHUNK_BYTES, maxBytes: MAX_SNAPSHOT_BYTES };
  }

  async putChunk(tenant: string, by: string, uploadId: string, seq: number, data: Buffer): Promise<void> {
    if (data.length === 0 || data.length > UPLOAD_CHUNK_BYTES) throw refuse("invalid_chunk", `A chunk is 1 to ${UPLOAD_CHUNK_BYTES} bytes.`, 400);
    if (!Number.isInteger(seq) || seq < 0 || seq * UPLOAD_CHUNK_BYTES >= MAX_SNAPSHOT_BYTES) throw refuse("invalid_chunk", "That chunk is beyond the largest snapshot accepted.", 413);
    await this.store.tenantTx(tenant, (tx) => tx`INSERT INTO backup.upload_chunks (upload_id, tenant_id, seq, data, created_by)
      VALUES (${uploadId}, ${tenant}, ${seq}, ${data}, ${by}) ON CONFLICT (upload_id, seq) DO UPDATE SET data = EXCLUDED.data`);
  }

  /** Assemble an upload, verify it fully, and keep it as an imported snapshot (fresh passkey). */
  async finishUpload(tenant: string, by: string, stepUpAt: number | undefined, uploadId: string, expectSha256: string): Promise<SnapshotView> {
    this.stepUp(by, stepUpAt, "importing a snapshot");
    const keys = await this.store.keys(tenant);
    return this.store.tenantTx(tenant, async (tx) => {
      const chunks = await tx<{ seq: number; data: Buffer; created_by: string }[]>`
        SELECT seq, data, created_by FROM backup.upload_chunks WHERE tenant_id = ${tenant} AND upload_id = ${uploadId} ORDER BY seq`;
      if (!chunks.length) throw refuse("not_found", "No upload with that id (it may have expired).", 404);
      if (chunks.some((c, i) => c.seq !== i)) throw refuse("upload_incomplete", "Some parts of the file did not arrive; upload it again.", 409);
      if (chunks.some((c) => c.created_by !== by)) throw refuse("forbidden", "This upload was started by someone else.", 403);
      const file = Buffer.concat(chunks.map((c) => c.data));
      if (sha256(file) !== expectSha256) throw refuse("upload_incomplete", "The uploaded file does not match its checksum; upload it again.", 409);
      await tx`DELETE FROM backup.upload_chunks WHERE tenant_id = ${tenant} AND upload_id = ${uploadId}`;
      const opened = openSnapshot(file, keys);
      const [dup] = await tx<{ snapshot_id: string }[]>`SELECT snapshot_id FROM backup.snapshots WHERE tenant_id = ${tenant} AND manifest_sha256 = ${opened.manifestSha256} LIMIT 1`;
      if (dup) return (await tx<Row[]>`SELECT snapshot_id, kind, taken_at, taken_by, stored_by, created_at, bytes, row_count, table_count, pinned_until, manifest
        FROM backup.snapshots WHERE snapshot_id = ${dup.snapshot_id}`).map((r) => this.view(r))[0]!;
      await this.save(tx, tenant, by, "imported", opened, file);
      const [r] = await tx<Row[]>`SELECT snapshot_id, kind, taken_at, taken_by, stored_by, created_at, bytes, row_count, table_count, pinned_until, manifest
        FROM backup.snapshots WHERE tenant_id = ${tenant} AND manifest_sha256 = ${opened.manifestSha256} AND kind = 'imported' ORDER BY created_at DESC LIMIT 1`;
      await this.audit(tx, tenant, by, "WorkspaceSnapshotImported", { snapshotId: r!.snapshot_id, takenAt: opened.manifest.takenAt, bytes: file.length, manifestSha256: opened.manifestSha256 });
      return this.view(r!);
    });
  }

  // ---------------------------------------------------------------- restore

  /** The checks a restore makes before changing anything; also shown to the administrator before they confirm. */
  async check(tenant: string, snapshotId: string): Promise<{ ok: boolean; problems: string[]; manifest: SnapshotManifest; phrase: string; removedEvents: number; reinsertedEvents: number }> {
    const { opened } = await this.load(tenant, snapshotId);
    return this.store.tenantTx(tenant, async (tx) => {
      const r = await this.verify(tx, tenant, opened);
      return { ok: !r.problems.length, problems: r.problems, manifest: opened.manifest, phrase: restorePhrase(opened.manifest), removedEvents: r.remove.length, reinsertedEvents: r.reinsert };
    });
  }

  private async load(tenant: string, snapshotId: string): Promise<{ opened: OpenedSnapshot }> {
    const keys = await this.store.keys(tenant);
    const [r] = await this.store.tenantTx(tenant, (tx) => tx<{ file: Buffer }[]>`SELECT file FROM backup.snapshots WHERE tenant_id = ${tenant} AND snapshot_id = ${snapshotId}`);
    if (!r) throw refuse("not_found", "No such snapshot in this workspace.", 404);
    return { opened: openSnapshot(r.file, keys) };
  }

  /**
   * Schema, keys and history checks inside `tx`. Loads the snapshot's events into a temporary table (_snapshot_events)
   * that restore reads from. Returns the positions of current events the snapshot does not hold (rolled back) and how
   * many snapshot events are missing now (inserted again).
   */
  private async verify(tx: TransactionSql, tenant: string, o: OpenedSnapshot): Promise<{ problems: string[]; remove: string[]; reinsert: number }> {
    const m = o.manifest, problems: string[] = [];
    const applied = new Set((await tx<{ id: string }[]>`SELECT id FROM public.schema_migrations`).map((r) => r.id));
    const missing = m.schema.migrations.filter((id) => !applied.has(id));
    if (missing.length) problems.push(`This snapshot was taken by a newer or different Q-Kuber version; this instance lacks ${missing.length} migration(s): ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", …" : ""}.`);
    const here = new Set(await this.tables(tx));
    for (const t of m.tables) {
      if (t.name === EVENTS || t.name === INBOX) continue;
      if (!here.has(t.name)) { if (t.rows) problems.push(`Table ${t.name} is in the snapshot but not restorable here.`); continue; }
      const cols = new Set(await this.columns(tx, t.name));
      const gone = t.columns.filter((c) => !cols.has(c));
      if (gone.length) problems.push(`Table ${t.name} has column(s) this instance no longer has: ${gone.join(", ")}.`);
    }
    const versions = new Set((await tx<{ version: number }[]>`SELECT version FROM keys.tenant_keys WHERE tenant_id = ${tenant} AND purpose = 'data'`).map((r) => r.version));
    const lost = m.dataKeyVersions.filter((v) => !versions.has(v));
    if (lost.length) problems.push(`The snapshot holds values sealed with data key version(s) ${lost.join(", ")}, which this workspace has since dropped; they could never be opened again.`);

    // History: load the snapshot's events, then compare with the event store (the identity stream is never rolled back).
    const evCols = (await this.columns(tx, EVENTS));
    const fileCols = m.tables.find((t) => t.name === EVENTS)?.columns ?? [];
    const gone = fileCols.filter((c) => !evCols.includes(c));
    if (gone.length) problems.push(`The event store here lacks column(s) the snapshot has: ${gone.join(", ")}.`);
    await tx.unsafe(`CREATE TEMP TABLE IF NOT EXISTS _snapshot_events (LIKE es.events) ON COMMIT DROP`);
    await tx.unsafe(`TRUNCATE _snapshot_events`);
    const shared = fileCols.filter((c) => evCols.includes(c));
    await this.insertLines(tx, "_snapshot_events", "es.events", shared, o.tables.get(EVENTS) ?? []);
    const idStream = identityStream(tenant);
    const [d] = await tx<{ n: number; sample: string | null }[]>`
      SELECT count(*)::int AS n, min(s.stream_id || '#' || s.stream_version) AS sample FROM _snapshot_events s JOIN es.events e ON e.event_id = s.event_id
      WHERE e.global_position <> s.global_position OR e.stream_id <> s.stream_id OR e.stream_version <> s.stream_version
         OR e.digest IS DISTINCT FROM s.digest OR e.link IS DISTINCT FROM s.link`;
    if (d!.n) problems.push(`The workspace's history has diverged from this snapshot (${d!.n} event(s) differ, first ${d!.sample}); it cannot be restored here.`);
    const [c] = await tx<{ n: number; sample: string | null }[]>`
      SELECT count(*)::int AS n, min(s.stream_id || '#' || s.stream_version) AS sample FROM _snapshot_events s
      JOIN es.events e ON e.stream_id = s.stream_id AND e.stream_version = s.stream_version AND e.event_id <> s.event_id
      WHERE s.stream_id = ${idStream}`;
    if (c!.n) problems.push(`The workspace's audit stream differs from this snapshot (${c!.n} event(s), first ${c!.sample}); it cannot be restored here.`);
    const [o2] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM _snapshot_events WHERE tenant_id <> ${tenant}`;
    if (o2!.n) problems.push("The snapshot's history holds events of another workspace.");
    const remove = (await tx<{ p: string }[]>`
      SELECT e.global_position::text AS p FROM es.events e WHERE e.tenant_id = ${tenant} AND e.stream_id <> ${idStream}
        AND NOT EXISTS (SELECT 1 FROM _snapshot_events s WHERE s.event_id = e.event_id) ORDER BY e.global_position`).map((r) => r.p);
    const [ri] = await tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM _snapshot_events s WHERE s.stream_id <> ${idStream}
        AND NOT EXISTS (SELECT 1 FROM es.events e WHERE e.event_id = s.event_id)`;
    return { problems, remove, reinsert: ri!.n };
  }

  /** Insert NDJSON rows into `target` (shaped like `shape`), only the given columns, in batches; numbers are parsed by PostgreSQL. */
  private async insertLines(tx: TransactionSql, target: string, shape: string, columns: string[], lines: string[], conflict = "") {
    if (!lines.length || !columns.length) return;
    const cols = columns.map((c) => `"${c}"`).join(", ");
    let batch: string[] = [], size = 0;
    const flush = async () => {
      if (!batch.length) return;
      await tx.unsafe(`INSERT INTO ${target} (${cols}) SELECT ${cols} FROM jsonb_populate_recordset(NULL::${shape}, $1::text::jsonb) ${conflict}`, [`[${batch.join(",")}]`]);
      batch = []; size = 0;
    };
    for (const l of lines) {
      batch.push(l); size += l.length;
      if (batch.length >= 2000 || size >= 8 * 1024 * 1024) await flush();
    }
    await flush();
  }

  /**
   * Restore the workspace to a snapshot (point in time). Fresh passkey and the exact phrase. Refused, with nothing
   * changed, if any check fails. A pinned pre-restore snapshot is taken first.
   */
  async restore(tenant: string, by: string, stepUpAt: number | undefined, snapshotId: string, confirm: string): Promise<RestoreResult> {
    this.stepUp(by, stepUpAt, "restoring the workspace");
    const { opened } = await this.load(tenant, snapshotId);
    const m = opened.manifest;
    if (confirm.trim() !== restorePhrase(m)) throw refuse("confirmation_mismatch", `Type exactly: ${restorePhrase(m)}`, 400);
    const pre = await this.check(tenant, snapshotId);
    if (!pre.ok) throw refuse("snapshot_incompatible", pre.problems.join(" "));
    const before = await this.create(tenant, by, undefined, "pre-restore");
    const restoreId = randomUUID();
    const result = await this.store.tenantTx(tenant, async (tx) => {
      await tx.unsafe(`SET LOCAL statement_timeout = '${Math.round(RESTORE_TIMEOUT_MS / 1000)}s'`);
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${restoreFenceKey(tenant)}, 0))`;
      // Checked again under the fence: nothing can be appended between this check and the rollback.
      const v = await this.verify(tx, tenant, opened);
      if (v.problems.length) throw refuse("snapshot_incompatible", v.problems.join(" "));
      // Every restorable table is replaced, including one added since the snapshot (its rows are newer, so it is emptied).
      const tables = await this.tables(tx);
      const kept = new Map<string, Record<string, unknown> | undefined>();
      for (const t of Object.keys(SNAPSHOT_KEPT_COLUMNS)) {
        const cols = SNAPSHOT_KEPT_COLUMNS[t]!;
        const [row] = await tx.unsafe(`SELECT ${cols.map((c) => `"${c}"`).join(", ")} FROM ${t} WHERE tenant_id = $1`, [tenant]) as Record<string, unknown>[];
        kept.set(t, row);
      }
      await tx`INSERT INTO backup.restores (restore_id, tenant_id, snapshot_id, pre_snapshot_id, taken_at, manifest_sha256, restored_by, state)
        VALUES (${restoreId}, ${tenant}, ${snapshotId}, ${before.snapshotId}, ${m.takenAt}, ${opened.manifestSha256}, ${by}, 'running')`;
      const [{ removed }] = await tx<[{ removed: number }]>`
        SELECT backup.apply_restore(${tenant}, ${restoreId}, ${[...tables].reverse()}::text[], ${v.remove}::bigint[]) AS removed` as unknown as [{ removed: number }];
      const counts: Record<string, number> = {};
      for (const t of tables) {
        const lines = opened.tables.get(t) ?? [];
        const meta = m.tables.find((x) => x.name === t);
        if (!meta || !lines.length) { counts[t] = 0; continue; }
        await this.insertLines(tx, t, t, meta.columns, lines);
        counts[t] = lines.length;
      }
      for (const [t, row] of kept) {
        if (!row) continue;
        const cols = Object.keys(row);
        await tx.unsafe(`UPDATE ${t} SET ${cols.map((c, i) => `"${c}" = $${i + 2}`).join(", ")} WHERE tenant_id = $1`, [tenant, ...cols.map((c) => row[c])] as never[]);
      }
      const evCols = (m.tables.find((x) => x.name === EVENTS)?.columns ?? []).map((c) => `"${c}"`).join(", ");
      const reinserted = evCols ? (await tx.unsafe(`INSERT INTO es.events (${evCols}) SELECT ${evCols} FROM _snapshot_events s
        WHERE s.stream_id <> $1 AND NOT EXISTS (SELECT 1 FROM es.events e WHERE e.event_id = s.event_id) ORDER BY s.global_position`, [identityStream(tenant)])).count : 0;
      const inbox = opened.tables.get(INBOX) ?? [];
      const inboxCols = m.tables.find((x) => x.name === INBOX)?.columns ?? [];
      // Which events each consumer had applied at the snapshot (apply_restore cleared the tenant's other inbox rows,
      // except the identity stream's), so the restored projections and their delivery records agree.
      await this.insertLines(tx, "es.inbox", "es.inbox", inboxCols, inbox, "ON CONFLICT DO NOTHING");
      const rows = Object.values(counts).reduce((a, b) => a + b, 0);
      await tx`UPDATE backup.restores SET state = 'done', finished_at = clock_timestamp(), removed_events = ${removed}, reinserted_events = ${reinserted},
        tables = ${tx.json(counts as never)} WHERE restore_id = ${restoreId}`;
      await this.audit(tx, tenant, by, "WorkspaceRestored", { restoreId, snapshotId, preRestoreSnapshotId: before.snapshotId, takenAt: m.takenAt,
        manifestSha256: opened.manifestSha256, removedEvents: removed, reinsertedEvents: reinserted, tables: tables.length, rows });
      return { restoreId, snapshotId, preRestoreSnapshotId: before.snapshotId, removedEvents: removed, reinsertedEvents: reinserted, tables: counts, rows };
    });
    this.onRestored(tenant);
    return result;
  }
}
