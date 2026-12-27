/**
 * ORG-13 workspace snapshot file format (no database): the tar and chunked-encryption codecs, the manifest seal, and
 * every refusal openSnapshot makes before a restore may even be considered.
 */
import { createHash, createHmac } from "node:crypto";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { TenantKeys } from "@kuber/crypto";
import { RETENTION } from "../apps/core/src/keys-admin.ts";
import {
  SNAPSHOT_CLEARED, SNAPSHOT_EXCLUDED, SNAPSHOT_FORMAT, SNAPSHOT_KEPT_COLUMNS, canonicalJson, decryptData, encryptData, manifestMac, openSnapshot,
  restorePhrase, snapshotFileName, tarPack, tarUnpack, type SnapshotManifest,
} from "../apps/core/src/workspace-snapshot.ts";

/** Enough of TenantKeys for the file format: a tenant and a derived key that differs per tenant. */
const keysFor = (tenant: string, secret = "s1"): TenantKeys => ({
  tenant, activeVersion: 1,
  deriveKey: (purpose: string, context: string) => createHmac("sha256", `${secret}|${tenant}`).update(`${purpose}|${context}`).digest(),
} as unknown as TenantKeys);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const ID = "6f1c1b2e-3c5d-4e7f-8a9b-0c1d2e3f4a5b";

/** A snapshot file built with the module's own codecs, as WorkspaceSnapshots.build writes it. */
function makeFile(keys: TenantKeys, rows: Record<string, string[]>, edit: (m: Omit<SnapshotManifest, "mac">) => void = () => {}) {
  const entries = Object.entries(rows).map(([name, lines]) => ({ name: `${name}.ndjson`, data: Buffer.from(lines.length ? lines.join("\n") + "\n" : "") }));
  const derive = (p: string, c: string) => keys.deriveKey(p, c);
  const enc = encryptData(derive("workspace-snapshot", `${keys.tenant}|${ID}`), ID, gzipSync(tarPack(entries)));
  const m: Omit<SnapshotManifest, "mac"> = {
    format: SNAPSHOT_FORMAT, snapshotId: ID, tenant: keys.tenant, takenAt: "2026-11-28T09:30:15.123Z", takenBy: "admin:asha", kind: "manual",
    schema: { migrations: ["es-001-events"], fingerprint: "x" }, eventHead: { position: "0", eventId: null, link: null, events: 0 },
    tables: entries.map((e) => ({ name: e.name.replace(/\.ndjson$/, ""), rows: rows[e.name.replace(/\.ndjson$/, "")]!.length, bytes: e.data.length, sha256: sha(e.data), columns: ["tenant_id", "v"] })),
    excluded: SNAPSHOT_EXCLUDED, keptColumns: SNAPSHOT_KEPT_COLUMNS, cleared: SNAPSHOT_CLEARED, dataKeyVersions: [1],
    data: { bytes: enc.length, sha256: sha(enc), encryption: "test" },
  };
  edit(m);
  const manifest = { ...m, mac: manifestMac(keys, m) };
  return { file: tarPack([{ name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) }, { name: "data.tar.gz.enc", data: enc }]), manifest, enc };
}

describe("ORG-13 snapshot file format", () => {
  it("tar round-trips entries and rejects a damaged header", () => {
    const a = Buffer.from("hello"), b = Buffer.alloc(1300, 7);
    const t = tarPack([{ name: "a.txt", data: a }, { name: "dir.b.ndjson", data: b }]);
    expect(t.length % 512).toBe(0);
    expect(tarUnpack(t)).toEqual([{ name: "a.txt", data: a }, { name: "dir.b.ndjson", data: b }]);
    const bad = Buffer.from(t); bad[10] = 65;
    expect(() => tarUnpack(bad)).toThrow(/checksum/);
    expect(() => tarPack([{ name: "x".repeat(101), data: a }])).toThrow(/too long/);
  });

  it("encrypts in chunks; any changed, dropped or swapped byte fails", () => {
    const key = Buffer.alloc(32, 1), plain = Buffer.alloc(2.5 * 1048576, 3);
    const enc = encryptData(key, ID, plain);
    expect(decryptData(key, ID, enc).equals(plain)).toBe(true);
    expect(() => decryptData(Buffer.alloc(32, 2), ID, enc)).toThrow();
    expect(() => decryptData(key, "another-snapshot", enc)).toThrow();
    const flipped = Buffer.from(enc); flipped[100] = flipped[100]! ^ 1;
    expect(() => decryptData(key, ID, flipped)).toThrow();
    expect(() => decryptData(key, ID, enc.subarray(0, enc.length - 1000))).toThrow();
    expect(decryptData(key, ID, encryptData(key, ID, Buffer.alloc(0))).length).toBe(0);
  });

  it("canonical JSON sorts keys and the phrase and file name carry tenant and UTC time", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }], u: undefined })).toBe('{"a":[{"c":3,"d":2}],"b":1}');
    expect(restorePhrase({ tenant: "acme", takenAt: "2026-11-28T09:30:15.123Z" })).toBe("RESTORE acme 2026-11-28 09:30:15");
    expect(snapshotFileName({ tenant: "acme", takenAt: "2026-11-28T09:30:15.123Z" })).toBe("kuber-acme-20261128T093015Z.kbs");
  });

  it("opens a good file and returns each table's lines", () => {
    const keys = keysFor("acme");
    const { file } = makeFile(keys, { "agent.parties": ['{"tenant_id":"acme","v":1}', '{"tenant_id":"acme","v":2.50}'], "es.inbox": ['{"consumer":"c","event_id":"e"}'] });
    const o = openSnapshot(file, keys);
    expect(o.manifest.tenant).toBe("acme");
    expect(o.tables.get("agent.parties")).toEqual(['{"tenant_id":"acme","v":1}', '{"tenant_id":"acme","v":2.50}']);
    expect(o.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses another workspace's snapshot, an edited manifest, changed data and foreign rows", () => {
    const acme = keysFor("acme");
    const { file } = makeFile(acme, { "agent.parties": ['{"tenant_id":"acme","v":1}'] });
    expect(() => openSnapshot(file, keysFor("globex"))).toThrow(/belongs to workspace acme; it cannot be restored into globex/);
    // Same tenant name, different keys (another instance): the seal does not verify.
    expect(() => openSnapshot(file, keysFor("acme", "other-instance"))).toThrow(/does not verify/);

    const [m, d] = tarUnpack(file);
    const edited = JSON.parse(m!.data.toString()); edited.takenBy = "admin:mallory";
    expect(() => openSnapshot(tarPack([{ name: "manifest.json", data: Buffer.from(JSON.stringify(edited)) }, d!]), acme)).toThrow(/does not verify/);
    const damaged = Buffer.from(d!.data); damaged[damaged.length - 5] = damaged[damaged.length - 5]! ^ 1;
    expect(() => openSnapshot(tarPack([m!, { name: "data.tar.gz.enc", data: damaged }]), acme)).toThrow(/checksum/);

    const foreign = makeFile(acme, { "agent.parties": ['{"tenant_id":"globex","v":1}'] });
    expect(() => openSnapshot(foreign.file, acme)).toThrow(/another workspace/);
    const wrongCount = makeFile(acme, { "agent.parties": ['{"tenant_id":"acme","v":1}'] }, (x) => { x.tables[0]!.rows = 2; });
    expect(() => openSnapshot(wrongCount.file, acme)).toThrow(/manifest says 2/);
    const oldFormat = makeFile(acme, {}, (x) => { x.format = "kuber-workspace-snapshot/0"; });
    expect(() => openSnapshot(oldFormat.file, acme)).toThrow(/format/);
    expect(() => openSnapshot(Buffer.from("not a tar"), acme)).toThrow(/not a Q-Kuber workspace snapshot/);
  });

  it("names only tables in the retention inventory, so a typo cannot leave one in the export", () => {
    for (const t of [...Object.keys(SNAPSHOT_EXCLUDED), ...SNAPSHOT_CLEARED, ...Object.keys(SNAPSHOT_KEPT_COLUMNS)]) expect(RETENTION[t], t).toBeDefined();
    // Credentials, keys and passkeys never leave the workspace in a snapshot, sealed or not.
    for (const t of ["keys.tenant_keys", "identity.credentials", "identity.tenant_keys", "identity.integrations", "identity.connector_credentials", "identity.sessions"])
      expect(SNAPSHOT_EXCLUDED[t], t).toBeDefined();
    expect(SNAPSHOT_KEPT_COLUMNS["identity.settings"]).toContain("anthropic_api_key");
  });
});
