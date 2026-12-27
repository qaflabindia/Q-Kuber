/**
 * Crypto-shredding reaches the agent's work memory: its rows are in another database, sealed with the memory
 * engine's own keys, so deleting a tenant's keys leaves them readable. shred, purge-shredded and reapply-shreds
 * delete them, and verify reports any that remain (or that it could not look).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Keyring, LocalFileKms } from "@kuber/crypto";
import { EventStore } from "@kuber/eventstore";
import { KeyAdmin } from "../apps/core/src/keys-admin.ts";
import { MEMORY_TABLE, workMemoryRecords, type MemoryRecords } from "../apps/core/src/memory-records.ts";
import { EngineWorkMemory } from "../apps/core/src/agent/work-memory.ts";
import { APP_ROLE, ROOT, freshDatabase, startCell } from "./helpers.ts";

// The engine's own PostgreSQL schema (Agent Memory Core, store.rs).
const AMC_RECORDS = `CREATE TABLE amc_records(tenant TEXT NOT NULL,namespace TEXT NOT NULL,id TEXT NOT NULL,
  revision BIGINT NOT NULL CHECK(revision>0),terms TEXT[] NOT NULL,envelope TEXT NOT NULL,PRIMARY KEY(tenant,namespace,id))`;
const OWNER = "superuser:maya";

const engineJson = (dir: string, content: string) => {
  mkdirSync(join(dir, "memory"), { recursive: true });
  const file = join(dir, "memory", "engine.json");
  writeFileSync(file, content, { mode: 0o600 });
  return file;
};

describe("crypto-shred reaches the work memory", () => {
  const dirs: string[] = [];
  const temp = () => { const d = mkdtempSync(join(tmpdir(), "kuber-shred-memory-")); dirs.push(d); return d; };
  let f: Awaited<ReturnType<typeof startCell>>, mem: Awaited<ReturnType<typeof freshDatabase>>;
  let owner: postgres.Sql, memOwner: postgres.Sql, admin: KeyAdmin, records: MemoryRecords;
  let keyDir: string, keyFile: string, keyring: Keyring, store: EventStore;

  const remember = async (tenant: string, ...ids: string[]) => {
    for (const id of ids) await memOwner`INSERT INTO amc_records VALUES (${tenant}, 'book:main', ${id}, 1, ARRAY['t'], 'sealed') ON CONFLICT DO NOTHING`;
  };
  const rows = async (tenant: string) => (await memOwner<{ n: number }[]>`SELECT count(*)::int AS n FROM amc_records WHERE tenant = ${tenant}`)[0]!.n;
  const adminWith = (memory: MemoryRecords) => new KeyAdmin(owner, keyring, store, 0, { memory });

  beforeAll(async () => {
    keyDir = temp(); keyFile = join(keyDir, "master.keys");
    LocalFileKms.create(keyFile);
    f = await startCell({ value: "2026-11-25" }, { kms: LocalFileKms.load(keyFile) });
    for (const t of ["gone", "stays", "by-cli"]) await f.cell.gl.openBook(t, "main", t, "individual", OWNER);
    await f.cell.settle();
    owner = postgres(f.db.ownerUrl, { max: 3, onnotice: () => undefined });
    keyring = new Keyring(owner, f.cell.keyring.kms, 0);
    store = new EventStore(owner, "admin", { keyring });

    mem = await freshDatabase();
    memOwner = postgres(mem.ownerUrl, { max: 1, onnotice: () => undefined });
    await memOwner.unsafe(AMC_RECORDS);
    // As deploy/memory-config.py's URL on a real instance: with sslrootcert, which only the engine understands.
    const url = new URL(mem.ownerUrl); url.searchParams.set("sslrootcert", "/certs/ca.crt");
    engineJson(keyDir, JSON.stringify({ url: url.toString() }));
    records = workMemoryRecords(f.db.ownerUrl, { KUBER_MASTER_KEY_FILE: keyFile });   // engine.json beside the key file
    admin = adminWith(records);
  });
  afterAll(async () => {
    await records?.close(); await memOwner?.end(); await owner?.end();
    await mem?.drop(); await f?.stop();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it("shred deletes the tenant's records and no one else's", async () => {
    await remember("gone", "a", "b"); await remember("stays", "a");
    const r = await admin.shred("gone", "operator:test", "erasure request");
    expect(r.purged[MEMORY_TABLE]).toBe(2);
    expect(await rows("gone")).toBe(0);
    expect(await rows("stays")).toBe(1);
    expect(await admin.verify(false)).toMatchObject({ residue: {}, unchecked: [] });
  });

  it("never deletes the records of a tenant that is not shredded", async () => {
    await expect(admin.purge("stays")).rejects.toThrow(/not shredded/);
    await admin.purgeShredded();
    expect(await rows("stays")).toBe(1);
  });

  it("verify reports records that remain; purge-shredded removes them", async () => {
    await remember("gone", "late");                                   // e.g. a task still running during the shred
    expect((await admin.verify(false)).residue).toEqual({ gone: { [MEMORY_TABLE]: 1 } });
    expect((await admin.purgeShredded()).gone).toEqual({ [MEMORY_TABLE]: 1 });
    expect((await admin.verify(false)).residue).toEqual({});
  });

  it("reapply-shreds deletes them again after a restore", async () => {
    await owner`DELETE FROM keys.shredded WHERE tenant_id = 'gone'`;
    await remember("gone", "restored");
    const r = await admin.reapplyShreds([{ tenant: "gone", by: "operator:test", reason: "erasure request" }]);
    expect(r.reshredded).toEqual(["gone"]);
    expect(r.purged.gone![MEMORY_TABLE]).toBe(1);
    expect(await rows("gone")).toBe(0);
    expect(await rows("stays")).toBe(1);
  });

  it("an unreachable memory database is never a clean result, and does not stop the other purges", async () => {
    await keyring.shred("also-gone", "operator:test", "erasure request");
    for (const t of ["also-gone", "gone"]) await owner`INSERT INTO evidence.balances VALUES (${t}, 'main', 'BANK', 1)`;
    const dir = temp();
    const down = workMemoryRecords(f.db.ownerUrl, { KUBER_MEMORY_CONFIG: engineJson(dir, JSON.stringify({ url: "postgres://kuber_memory:hunter2@127.0.0.1:1/kuber_memory" })) });
    try {
      const v = await adminWith(down).erasureReport();
      expect(v.unchecked).toHaveLength(1);
      expect(v.unchecked[0]).toContain(MEMORY_TABLE);
      expect(v.unchecked[0]).not.toContain("hunter2");
      await expect(adminWith(down).purgeShredded()).rejects.toThrow(/work memory records are NOT.*purge-shredded/s);
      expect(await owner`SELECT 1 FROM evidence.balances WHERE tenant_id IN ('gone', 'also-gone')`).toHaveLength(0);
    } finally { await down.close(); }
  });

  it("reports an engine.json it cannot use without echoing it (it holds the engine's keys)", async () => {
    for (const [content, message] of [['{"url": SECRET-KEY', /cannot read a database URL/], ['{"url": "sqlite:///SECRET-KEY.db"}', /kept in sqlite/]] as const) {
      const bad = workMemoryRecords(f.db.ownerUrl, { KUBER_MEMORY_CONFIG: engineJson(temp(), content) });
      const error = await bad.count("gone").then(() => null, (e: Error) => e);
      expect(error?.message).toMatch(message);
      expect(error?.message).not.toContain("SECRET-KEY");
      await bad.close();
    }
  });

  it("without engine.json, still finds the memory database on the owner's server; with neither, there is nothing to erase", async () => {
    const name = new URL(mem.ownerUrl).pathname.slice(1);
    await remember("gone", "unmounted");
    const found = workMemoryRecords(f.db.ownerUrl, { KUBER_MEMORY_DATABASE: name });
    expect(await found.count("gone")).toBe(1);
    expect(await found.purge("gone")).toBe(1);
    await found.close();
    const none = workMemoryRecords(f.db.ownerUrl, { KUBER_MEMORY_DATABASE: `absent_${randomBytes(4).toString("hex")}` });
    expect(await none.count("gone")).toBe(0);
    expect(await none.purge("gone")).toBe(0);
    await none.close();
  });

  it("the operator's commands cover it: keys shred, verify and purge-shredded", async () => {
    const keys = async (...args: string[]) => promisify(execFile)("npx", ["tsx", "apps/core/src/keys-cli.ts", ...args], {
      cwd: ROOT, env: { ...process.env, KUBER_MASTER_KEY_FILE: keyFile, MIGRATION_URL: f.db.ownerUrl, APP_ROLE, KUBER_MEMORY_CONFIG: "", KUBER_SHRED_LEDGER: join(keyDir, "shredded.jsonl") },
    }).then((r) => ({ code: 0, out: r.stdout }), (e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, out: e.stdout + e.stderr }));

    await remember("by-cli", "a", "b", "c");
    const shred = await keys("shred", "by-cli", "--reason", "erasure request", "--confirm", "by-cli");
    expect(shred.out).toContain(`'${MEMORY_TABLE}': 3`);
    expect(await rows("by-cli")).toBe(0);

    await remember("by-cli", "late");
    const dirty = await keys("verify");
    expect(dirty.out).toMatch(/READABLE AFTER SHRED.*amc_records/);
    expect(dirty.code).toBe(1);
    await keys("purge-shredded");
    const clean = await keys("verify");
    expect(clean.out).toContain("nothing readable remains for shredded tenants");
    expect(clean.code).toBe(0);
    expect(await rows("stays")).toBe(1);
  }, 120_000);
});

/** Against the real engine, when its binary is here (the core image) and the test server is on loopback. */
const ENGINE = process.env.KUBER_MEMORY_ENGINE_BIN ?? "/opt/memory-engine/memories-engine";
const loopback = /@(127\.0\.0\.1|\[::1\])[:/]/.test(process.env.TEST_DATABASE_ADMIN_URL ?? "");
describe.skipIf(!existsSync(ENGINE) || !loopback)("work memory written by the engine is gone after a shred", () => {
  it("remember, shred, and the engine recalls nothing", async () => {
    const f = await startCell({ value: "2026-11-25" }), mem = await freshDatabase();
    const dir = mkdtempSync(join(tmpdir(), "kuber-shred-engine-"));
    const owner = postgres(f.db.ownerUrl, { max: 3, onnotice: () => undefined });
    const keyring = new Keyring(owner, f.cell.keyring.kms, 0);
    const token = randomBytes(36).toString("base64url"), key = () => randomBytes(32).toString("base64");
    const url = new URL(mem.ownerUrl); url.search = "";
    const config = engineJson(dir, JSON.stringify({
      url: url.toString(), active_key: "k1", encryption_keys: { k1: key() }, audit_keys: { k1: key() }, index_key: key(),
      initialize_schema: true, allow_insecure_loopback: true,
      credentials: [{ subject: "kuber-core", token_sha256: createHash("sha256").update(token).digest("hex"),
        grants: ["gone", "stays"].map((tenant) => ({ tenant, namespace: "book:main", actions: ["health", "get", "recall", "remember", "handoff"] })) }],
    }));
    const engine = new EngineWorkMemory(ENGINE, config, token);
    const records = workMemoryRecords(f.db.ownerUrl, { KUBER_MEMORY_CONFIG: config });
    try {
      for (const t of ["gone", "stays"]) expect(await engine.remember(t, "main", { title: "Quarterly budget", content: "budget lines prepared", key: `turn:${t}` })).toBeTruthy();
      expect(await engine.recall("gone", "main", "budget")).toHaveLength(1);
      await new KeyAdmin(owner, keyring, new EventStore(owner, "admin", { keyring }), 0, { memory: records }).shred("gone", "operator:test", "erasure request");
      expect(await engine.recall("gone", "main", "budget")).toEqual([]);
      expect(await engine.recall("stays", "main", "budget")).toHaveLength(1);
    } finally {
      (engine as unknown as { child: { kill(): void } | null }).child?.kill();
      await records.close(); await owner.end(); await mem.drop(); await f.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
