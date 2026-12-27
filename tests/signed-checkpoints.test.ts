/**
 * KMS-signed chain-head checkpoints. A checkpoint (stream, version, link) is signed by the KMS
 * under the tenant-bound context `es.verify_checkpoints|<tenant>`. Every verification checks every
 * stored signature, so a forged, altered, replayed or orphaned-key checkpoint is reported and
 * never advances. Rotation re-signs under the new key (only what verifies); a key that still signs
 * checkpoints cannot be retired; unsigned checkpoints from before signing are reported and adopted
 * only on request.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uuid } from "@kuber/contracts";
import { Keyring, LocalFileKms, MemoryKms, type Kms } from "@kuber/crypto";
import { EventStore } from "@kuber/eventstore";
import type { Cell } from "@kuber/core";
import { enrol, startCell } from "./helpers.ts";

const T = "sck", B = "main", B2 = "second", OWNER = "owner:sck";
const STREAM = `${T}/book/${B}`, STREAM2 = `${T}/book/${B2}`;
const kms = new MemoryKms();
let cell: Cell, stop: () => Promise<void>, owner: postgres.Sql, store: EventStore;

const post = (book: string, n: number) => cell.gl.execute(T, book, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-10-01", narration: `journal ${n}`,
  lines: [{ accountId: "LIVING", amount: String(100 + n), dimensions: {} }, { accountId: "BANK", amount: String(-(100 + n)), dimensions: {} }] }, { principal: OWNER });
type Cp = { stream_id: string; stream_version: number; link: string; signature: string | null; signing_key_id: string | null };
const cp = async (stream: string) => (await owner<Cp[]>`SELECT stream_id, stream_version, link, signature, signing_key_id FROM es.verify_checkpoints WHERE stream_id = ${stream}`)[0];
const verify = (s: EventStore = store, record = false) => s.verifyStorage({ deep: true, tenantId: T, record });
const withKms = (k: Kms) => new EventStore(owner, "chk", { keyring: new Keyring(owner, k, 0), legacy: "allow", signCheckpoints: true });
/** A view of a KMS in which some master keys are gone, as after `keys retire-master`. */
const without = (k: MemoryKms, ...ids: string[]): Kms => ({
  name: "memory", activeKekId: () => k.activeKekId(), kekIds: () => k.kekIds().filter((x) => !ids.includes(x)),
  wrap: (a, b) => k.wrap(a, b), unwrap: (a, b, c) => k.unwrap(a, b, c), sign: (a, b) => k.sign(a, b), verify: (a, b, c, d) => k.verify(a, b, c, d),
});

beforeAll(async () => {
  const f = await startCell({ value: "2026-10-25" }, { kms });
  ({ cell, stop } = f);
  store = cell.store;
  owner = postgres(f.db.ownerUrl, { max: 2, onnotice: () => undefined });
  await enrol(cell, T, [OWNER]);
  for (const b of [B, B2]) await cell.gl.openBook(T, b, T, "individual", OWNER);
  for (let i = 0; i < 4; i++) { await post(B, i); await post(B2, i); }
});
afterAll(async () => { await owner.end(); await stop(); });

describe("signing", () => {
  it("a verification records checkpoints signed by the active master key, bound to tenant, stream, version and link", async () => {
    const r = await verify(store, true);
    expect(r.problems).toEqual([]);
    expect(r.checkpointed).toBeGreaterThan(0);
    const c = (await cp(STREAM))!;
    expect(c.signing_key_id).toBe(kms.activeKekId());
    expect(c.signature).toBeTruthy();
    const payload = JSON.stringify({ tenant: T, stream: STREAM, version: c.stream_version, link: c.link });
    expect(await kms.verify(payload, c.signing_key_id!, c.signature!, `es.verify_checkpoints|${T}`)).toBe(true);
    expect(await kms.verify(payload, c.signing_key_id!, c.signature!, "es.verify_checkpoints|other-tenant")).toBe(false);   // tenant-bound
    expect(await kms.verify(payload.replace(`"version":${c.stream_version}`, `"version":${c.stream_version + 1}`), c.signing_key_id!, c.signature!, `es.verify_checkpoints|${T}`)).toBe(false);
    expect((await store.checkpointKeyUsage())[kms.activeKekId()]).toBeGreaterThanOrEqual(2);
  });
  it("a clean second verification, full or incremental, finds nothing", async () => {
    expect((await store.verifyStorage({ deep: true, tenantId: T, incremental: true })).problems).toEqual([]);
    expect((await verify()).problems).toEqual([]);
  });
});

describe("tampering with a checkpoint", () => {
  const set = (stream: string, fields: Partial<Cp>) => owner`UPDATE es.verify_checkpoints SET ${owner(fields as never)} WHERE stream_id = ${stream}`;
  it("an altered signature is reported by full and incremental verification, and the checkpoint does not move", async () => {
    const good = (await cp(STREAM))!;
    await post(B, 90);
    await set(STREAM, { signature: good.signature!.replace(/.$/, good.signature!.endsWith("A") ? "B" : "A") });
    try {
      for (const incremental of [false, true]) {
        const r = await store.verifyStorage({ deep: true, tenantId: T, incremental, record: true });
        expect(r.problems.join("\n"), `incremental=${incremental}`).toMatch(new RegExp(`${STREAM}#${good.stream_version}: checkpoint signature is invalid`));
        expect((await cp(STREAM))!.stream_version).toBe(good.stream_version);
      }
      const v = await store.verifyStream(T, STREAM);
      expect(v.problems.join()).toMatch(/signature is invalid/);
      expect(v.checkpointed).toBe(false);
    } finally { await set(STREAM, { signature: good.signature }); }
    const ok = await store.verifyStream(T, STREAM);
    expect(ok.problems).toEqual([]);
    expect(ok.checkpointed).toBe(true);
  });
  it("a checkpoint whose version or link was changed fails: the signature covers both", async () => {
    const good = (await cp(STREAM))!;
    await set(STREAM, { stream_version: good.stream_version - 1 });
    try { expect((await verify()).problems.join()).toMatch(/signature is invalid/); } finally { await set(STREAM, { stream_version: good.stream_version }); }
    await set(STREAM, { link: "0".repeat(64) });
    try { expect((await verify()).problems.join()).toMatch(/signature is invalid/); } finally { await set(STREAM, { link: good.link }); }
    expect((await verify()).problems).toEqual([]);
  });
  it("a valid signature copied onto another stream's checkpoint is rejected (not replayable)", async () => {
    const a = (await cp(STREAM))!, b = (await cp(STREAM2))!;
    await set(STREAM2, { signature: a.signature, signing_key_id: a.signing_key_id });
    try { expect((await verify()).problems.join()).toMatch(new RegExp(`${STREAM2}#\\d+: checkpoint signature is invalid`)); }
    finally { await set(STREAM2, { signature: b.signature, signing_key_id: b.signing_key_id }); }
  });
  it("a forged key id is reported as a missing key, not accepted", async () => {
    const good = (await cp(STREAM))!;
    await set(STREAM, { signing_key_id: "kek-forged" });
    try { expect((await verify()).problems.join()).toMatch(/signed under master key kek-forged, which is not in the key store/); }
    finally { await set(STREAM, { signing_key_id: good.signing_key_id }); }
  });
  it("the application role cannot write or sign a checkpoint", async () => {
    await expect(cell.store.tenantTx(T, (tx) => tx`UPDATE es.verify_checkpoints SET signature = 'x' WHERE tenant_id = ${T}`)).rejects.toThrow(/permission denied/);
  });
});

describe("rotation and retirement", () => {
  let oldKey: string;
  const incremental = (s: EventStore = store) => s.verifyStorage({ deep: true, tenantId: T, incremental: true, record: true });
  it("after a master-key rotation, old signatures still verify and the usage shows both keys until checkpoints are re-signed", async () => {
    oldKey = kms.activeKekId();
    const fresh = kms.rotate();
    expect((await incremental()).problems).toEqual([]);                              // the old key is still in the key store
    await post(B, 91);
    expect((await incremental()).problems).toEqual([]);                              // moves B's checkpoint only: signed by the new key
    const usage = await store.checkpointKeyUsage();
    expect(usage[oldKey]).toBeGreaterThan(0);
    expect(usage[fresh]).toBeGreaterThan(0);
  });
  it("retiring the old key before re-signing makes its checkpoints unverifiable, and says so", async () => {
    const r = await withKms(without(kms, oldKey)).verifyStorage({ deep: true, tenantId: T });
    expect(r.problems.join()).toMatch(new RegExp(`signed under master key ${oldKey}, which is not in the key store`));
  });
  it("re-signing moves every checkpoint to the active key, only after checking each one", async () => {
    const r = await store.resignCheckpoints({ tenantId: T });
    expect(r).toMatchObject({ problems: [] });
    expect(r.resigned).toBeGreaterThan(0);
    expect((await store.checkpointKeyUsage())[oldKey] ?? 0).toBe(0);
    expect((await store.resignCheckpoints({ tenantId: T })).resigned).toBe(0);      // idempotent
    const retired = await withKms(without(kms, oldKey)).verifyStorage({ deep: true, tenantId: T });
    expect(retired.problems).toEqual([]);                                           // now safe to retire the old key
  });
  it("re-signing never launders a bad checkpoint: an invalid signature or a changed chain is reported and left alone", async () => {
    const previous = kms.activeKekId();
    kms.rotate();
    const c = (await cp(STREAM2))!;
    expect(c.signing_key_id).toBe(previous);
    await owner`UPDATE es.verify_checkpoints SET signature = 'AAAA' WHERE stream_id = ${STREAM2}`;
    const r1 = await store.resignCheckpoints({ tenantId: T });
    expect(r1.problems.join()).toMatch(new RegExp(`${STREAM2}#${c.stream_version}: existing signature is invalid; not re-signed`));
    expect((await cp(STREAM2))!.signature).toBe("AAAA");
    expect((await verify()).problems.join()).toMatch(/signature is invalid/);
    await owner`UPDATE es.verify_checkpoints SET signature = ${c.signature} WHERE stream_id = ${STREAM2}`;

    const setLink = (link: string) => owner.begin(async (t) => {
      await t`ALTER TABLE es.events DISABLE TRIGGER events_append_only`;
      await t`UPDATE es.events SET link = ${link} WHERE stream_id = ${STREAM2} AND stream_version = ${c.stream_version}`;
      await t`ALTER TABLE es.events ENABLE TRIGGER events_append_only`;
    });
    await setLink("f".repeat(64));
    try {
      const r2 = await store.resignCheckpoints({ tenantId: T });
      expect(r2.problems.join()).toMatch(new RegExp(`${STREAM2}#${c.stream_version}: stored chain no longer matches the checkpoint; not re-signed`));
      expect((await cp(STREAM2))!.signing_key_id).toBe(previous);
    } finally { await setLink(c.link); }
    expect((await store.resignCheckpoints({ tenantId: T })).problems).toEqual([]);
    expect((await cp(STREAM2))!.signing_key_id).toBe(kms.activeKekId());
  });
});

describe("unsigned checkpoints from before signing", () => {
  it("are counted but not failed, left alone by rotation, and signed only on request", async () => {
    // a clean chain again: a fresh tenant stream keeps this independent of the tampering above
    await owner`UPDATE es.verify_checkpoints SET signature = NULL, signing_key_id = NULL WHERE stream_id = ${STREAM}`;
    const r = await store.verifyStorage({ deep: true, tenantId: T, streamId: STREAM });
    expect(r.problems).toEqual([]);
    expect(r.checkpointsUnsigned).toBe(1);
    expect((await store.resignCheckpoints({ tenantId: T })).resigned).toBe(0);
    expect((await cp(STREAM))!.signature).toBeNull();
    expect((await store.resignCheckpoints({ tenantId: T, adoptUnsigned: true })).resigned).toBeGreaterThanOrEqual(1);
    const c = (await cp(STREAM))!;
    expect(c).toMatchObject({ signing_key_id: kms.activeKekId() });
    expect((await store.verifyStorage({ deep: true, tenantId: T, streamId: STREAM })).checkpointsUnsigned).toBe(0);
  });
  it("a signature without its key id (or the reverse) is refused by the database", async () => {
    await expect(owner`UPDATE es.verify_checkpoints SET signing_key_id = NULL WHERE stream_id = ${STREAM}`).rejects.toThrow(/signed_checkpoint_pair/);
  });
});

describe("the local key-file KMS signs and verifies", () => {
  it("round-trips, binds the context, survives rotation, and refuses a removed or unknown key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kuber-kms-"));
    try {
      const path = join(dir, "keys.json");
      const first = LocalFileKms.create(path);
      const k = LocalFileKms.load(path);
      const s = await k.sign("payload", "ctx");
      expect(s.keyId).toBe(first);
      expect(await k.verify("payload", s.keyId, s.signature, "ctx")).toBe(true);
      expect(await k.verify("payload!", s.keyId, s.signature, "ctx")).toBe(false);
      expect(await k.verify("payload", s.keyId, s.signature, "other")).toBe(false);
      expect(await k.verify("payload", "kek-unknown", s.signature, "ctx")).toBe(false);
      expect(await k.verify("payload", s.keyId, s.signature.slice(1), "ctx")).toBe(false);          // length mismatch
      const second = k.addKek();
      expect((await k.sign("payload", "ctx")).keyId).toBe(second);
      expect(await k.verify("payload", s.keyId, s.signature, "ctx")).toBe(true);                    // old key still verifies
      k.removeKek(first);
      expect(await k.verify("payload", s.keyId, s.signature, "ctx")).toBe(false);                   // retired: unverifiable
      expect(await LocalFileKms.load(path).verify("payload", s.keyId, s.signature, "ctx")).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
