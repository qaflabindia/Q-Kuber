/**
 * INT-ANCHOR-01: chain heads anchored on a distributed ledger. Each pass batches the heads that moved
 * into a Merkle root, chained per tenant on the ledger. Verification recomputes every anchored head
 * from the event store and checks it against the ledger, so a rewritten or removed event, a forged
 * batch, a lost batch or a ledger record that disagrees is reported. Audit certificates prove one
 * event (and its workflow) up to the ledger without Q-Kuber's keys or database.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { uuid } from "@kuber/contracts";
import { MemoryKms } from "@kuber/crypto";
import {
  Anchorer, GENESIS_ROOT, MemoryAnchorProvider, auditCertificate, checkNext, inclusionPath, leafHash, merkleRoot,
  rootFromPath, verifyCertificate,
} from "@kuber/anchor";
import type { Cell } from "@kuber/core";
import { enrol, startCell } from "./helpers.ts";

const T = "anc", T2 = "anc2", B = "main", OWNER = "owner:anc", NS = "test-cell";
let cell: Cell, stop: () => Promise<void>, owner: postgres.Sql, app: postgres.Sql, ledger: MemoryAnchorProvider, anchorer: Anchorer;

const post = (tenant: string, n: number) => cell.gl.execute(tenant, B, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-10-01", narration: `journal ${n}`,
  lines: [{ accountId: "LIVING", amount: String(100 + n), dimensions: {} }, { accountId: "BANK", amount: String(-(100 + n)), dimensions: {} }] }, { principal: tenant === T ? OWNER : "owner:anc2" });
const lastEvent = async (tenant: string) => (await owner<{ event_id: string; stream_id: string; stream_version: number }[]>`
  SELECT event_id, stream_id, stream_version FROM es.events WHERE tenant_id = ${tenant} AND stream_id = ${`${tenant}/book/${B}`} ORDER BY stream_version DESC LIMIT 1`)[0]!;

/** An attacker with owner rights who disables the append-only guard. */
const tamper = (fn: (t: postgres.TransactionSql) => Promise<unknown>) => owner.begin(async (t) => {
  await t`ALTER TABLE es.events DISABLE TRIGGER events_append_only`;
  await fn(t);
  await t`ALTER TABLE es.events ENABLE TRIGGER events_append_only`;
});

beforeAll(async () => {
  const f = await startCell({ value: "2026-10-25" }, { kms: new MemoryKms() });
  ({ cell, stop } = f);
  owner = postgres(f.db.ownerUrl, { max: 2, onnotice: () => undefined });
  app = postgres(f.db.url, { max: 1, onnotice: () => undefined });
  await enrol(cell, T, [OWNER]);
  await enrol(cell, T2, ["owner:anc2"]);
  await cell.gl.openBook(T, B, T, "individual", OWNER);
  await cell.gl.openBook(T2, B, T2, "individual", "owner:anc2");
  for (let i = 0; i < 3; i++) { await post(T, i); await post(T2, i); }
  ledger = new MemoryAnchorProvider();
  anchorer = new Anchorer({ sql: postgres(f.db.systemUrl, { max: 2, onnotice: () => undefined }), provider: ledger, namespace: NS, maxLeaves: 3 });
});
afterAll(async () => { await app.end(); await owner.end(); await stop(); });

describe("Merkle tree (RFC 9162)", () => {
  it("every leaf's audit path leads to the root, for trees of 1 to 33 leaves, and a wrong leaf or index does not", () => {
    for (let n = 1; n <= 33; n++) {
      const leaves = Array.from({ length: n }, (_, i) => leafHash(`leaf ${i}`));
      const root = merkleRoot(leaves);
      for (let m = 0; m < n; m++) {
        const path = inclusionPath(leaves, m);
        expect(rootFromPath(leaves[m]!, m, n, path)).toBe(root);
        expect(rootFromPath(leafHash("other"), m, n, path)).not.toBe(root);
        if (n > 1) expect(rootFromPath(leaves[m]!, (m + 1) % n, n, path)).not.toBe(root);
      }
    }
  });

  it("the ledger's ordering rules: first anchor extends genesis, each next one names the head's root", () => {
    const r = "a".repeat(64), base = { namespace: NS, tenantId: T, root: r, leafCount: 1 };
    expect(checkNext({ ...base, seq: 1, prevRoot: GENESIS_ROOT }, null)).toBeNull();
    expect(checkNext({ ...base, seq: 2, prevRoot: GENESIS_ROOT }, null)).toMatch(/out of order/);
    expect(checkNext({ ...base, seq: 2, prevRoot: "b".repeat(64) }, { seq: 1, root: r })).toMatch(/does not extend/);
    expect(checkNext({ ...base, seq: 2, prevRoot: r }, { seq: 1, root: r })).toBeNull();
    expect(checkNext({ ...base, seq: 1, prevRoot: GENESIS_ROOT, root: "XYZ" }, null)).toMatch(/hex/);
  });
});

describe("anchoring", () => {
  it("anchors every tenant's heads in batches chained on the ledger, and a second pass with nothing new adds nothing", async () => {
    const r = await anchorer.runOnce();
    expect(r.errors).toEqual([]);
    expect(r.anchored).toBeGreaterThanOrEqual(2);
    for (const t of [T, T2]) {
      const batches = await owner<{ seq: number; prev_root: string; root: string; state: string; tx_id: string }[]>`SELECT * FROM es.anchor_batches WHERE tenant_id = ${t} ORDER BY seq`;
      expect(batches.every((b) => b.state === "anchored" && b.tx_id)).toBe(true);
      expect(batches[0]!.prev_root).toBe(GENESIS_ROOT);
      for (let i = 1; i < batches.length; i++) expect(batches[i]!.prev_root).toBe(batches[i - 1]!.root);
      expect(await ledger.headSeq(NS, t)).toBe(batches.length);
    }
    const again = await anchorer.runOnce();
    expect(again.created).toBe(0);
    const v = await anchorer.verify();
    expect(v.problems).toEqual([]);
    expect(v.unanchoredStreams).toBe(0);
  });

  it("new events move a head: the next batch anchors only what moved", async () => {
    const before = await owner<{ n: number }[]>`SELECT count(*)::int AS n FROM es.anchor_batches WHERE tenant_id = ${T}`;
    await post(T, 10);
    expect((await anchorer.verify(T)).unanchoredStreams).toBeGreaterThan(0);
    await anchorer.runOnce(T);
    const after = await owner<{ seq: number; leaf_count: number }[]>`SELECT seq, leaf_count FROM es.anchor_batches WHERE tenant_id = ${T} ORDER BY seq DESC LIMIT 1`;
    expect(after[0]!.seq).toBe(before[0]!.n + 1);
    const leaves = await owner<{ stream_id: string }[]>`SELECT stream_id FROM es.anchor_leaves WHERE tenant_id = ${T} AND seq = ${after[0]!.seq}`;
    expect(leaves.map((l) => l.stream_id)).toContain(`${T}/book/${B}`);
    expect((await anchorer.verify(T)).problems).toEqual([]);
  });

  it("an unreachable ledger leaves the batch pending and blocks later ones; the next pass anchors them in order", async () => {
    await post(T, 11);
    ledger.failures = 1;
    const r = await anchorer.runOnce(T);
    expect(r.pending).toBe(1);
    const [p] = await owner<{ state: string; attempts: number; last_error: string }[]>`SELECT state, attempts, last_error FROM es.anchor_batches WHERE tenant_id = ${T} ORDER BY seq DESC LIMIT 1`;
    expect(p).toMatchObject({ state: "pending", attempts: 1, last_error: "ledger unavailable" });
    expect((await anchorer.status()).pendingBatches).toBe(1);
    await post(T, 12);
    const r2 = await anchorer.runOnce(T);
    expect(r2.errors).toEqual([]);
    expect((await anchorer.status()).pendingBatches).toBe(0);
    expect((await anchorer.verify(T)).problems).toEqual([]);
  });

  it("a reply lost after the ledger committed is recovered: the retry adopts the committed transaction", async () => {
    await post(T, 13);
    ledger.loseReplies = 1;
    const r = await anchorer.runOnce(T);
    expect(r.errors).toEqual([]);
    const [b] = await owner<{ seq: number; state: string; tx_id: string }[]>`SELECT seq, state, tx_id FROM es.anchor_batches WHERE tenant_id = ${T} ORDER BY seq DESC LIMIT 1`;
    expect(b!.state).toBe("anchored");
    expect(b!.tx_id).toBe((await ledger.fetch(NS, T, b!.seq))!.txId);
  });

  it("the application role can read anchors but not write them", async () => {
    await expect(app.begin(async (t) => {
      await t`SELECT set_config('kuber.tenant', ${T}, true)`;
      await t`UPDATE es.anchor_batches SET root = ${"f".repeat(64)} WHERE tenant_id = ${T}`;
    })).rejects.toThrow(/permission denied/);
    const rows = await app.begin(async (t) => { await t`SELECT set_config('kuber.tenant', ${T}, true)`; return t`SELECT seq FROM es.anchor_batches`; });
    expect(rows.length).toBeGreaterThan(0);
  });
});

describe("audit certificate", () => {
  it("proves an event up to the ledger, checkable with nothing but the certificate and the ledger", async () => {
    const e = await lastEvent(T);
    await anchorer.runOnce(T);
    const cert = (await auditCertificate(cell.store, NS, T, e.event_id))!;
    expect(cert.subject.anchor).not.toBeNull();
    expect(cert.subject.principal).toBeTruthy();
    expect(await verifyCertificate(cert, ledger)).toEqual([]);
  });

  it("an older event is proved through the digests of the events after it", async () => {
    const [first] = await owner<{ event_id: string }[]>`SELECT event_id FROM es.events WHERE stream_id = ${`${T}/book/${B}`} ORDER BY stream_version LIMIT 1`;
    const cert = (await auditCertificate(cell.store, NS, T, first!.event_id))!;
    expect(cert.subject.following.length).toBeGreaterThan(0);
    expect(await verifyCertificate(cert, ledger)).toEqual([]);
  });

  it("a changed certificate fails: a different digest, a dropped following event or a forged root", async () => {
    const [first] = await owner<{ event_id: string }[]>`SELECT event_id FROM es.events WHERE stream_id = ${`${T}/book/${B}`} ORDER BY stream_version LIMIT 1`;
    const cert = (await auditCertificate(cell.store, NS, T, first!.event_id))!;
    const clone = () => JSON.parse(JSON.stringify(cert)) as typeof cert;
    const a = clone(); a.subject.digest = "0".repeat(64);
    expect((await verifyCertificate(a, ledger)).join()).toMatch(/does not follow/);
    const b = clone(); b.subject.following.splice(0, 1);
    expect((await verifyCertificate(b, ledger)).join()).toMatch(/skips version|does not reach/);
    const c = clone(); c.subject.anchor!.root = "e".repeat(64);
    expect((await verifyCertificate(c, ledger)).join()).toMatch(/Merkle path|differs/);
  });

  it("an event that is not yet anchored says so", async () => {
    await post(T, 20);
    const e = await lastEvent(T);
    const cert = (await auditCertificate(cell.store, NS, T, e.event_id))!;
    expect(cert.subject.anchor).toBeNull();
    expect((await verifyCertificate(cert, ledger)).join()).toMatch(/not yet anchored/);
    await anchorer.runOnce(T);
  });
});

describe("tamper detection", () => {
  it("an event rewritten after anchoring (link chain recomputed to hide it) is reported", async () => {
    const e = await lastEvent(T2);
    const [{ link }] = await owner<{ link: string }[]>`SELECT link FROM es.events WHERE event_id = ${e.event_id}` as unknown as [{ link: string }];
    await tamper((t) => t`UPDATE es.events SET link = ${"1".repeat(64)} WHERE event_id = ${e.event_id}`);
    try {
      expect((await anchorer.verify(T2)).problems.join()).toMatch(/rewritten after it was anchored/);
    } finally {
      await tamper((t) => t`UPDATE es.events SET link = ${link} WHERE event_id = ${e.event_id}`);
    }
    expect((await anchorer.verify(T2)).problems).toEqual([]);
  });

  it("a batch removed from the database is reported, because the ledger still holds it", async () => {
    const [last] = await owner<{ seq: number }[]>`SELECT max(seq)::int AS seq FROM es.anchor_batches WHERE tenant_id = ${T2}`;
    const saved = await owner`SELECT * FROM es.anchor_leaves WHERE tenant_id = ${T2} AND seq = ${last!.seq}`;
    const [batch] = await owner`SELECT * FROM es.anchor_batches WHERE tenant_id = ${T2} AND seq = ${last!.seq}`;
    await owner`DELETE FROM es.anchor_leaves WHERE tenant_id = ${T2} AND seq = ${last!.seq}`;
    await owner`DELETE FROM es.anchor_batches WHERE tenant_id = ${T2} AND seq = ${last!.seq}`;
    try {
      expect((await anchorer.verify(T2)).problems.join()).toMatch(/the ledger holds 1 anchor\(s\) after batch/);
    } finally {
      await owner`INSERT INTO es.anchor_batches ${owner(batch!)}`;
      await owner`INSERT INTO es.anchor_leaves ${owner(saved as never)}`;
    }
    expect((await anchorer.verify(T2)).problems).toEqual([]);
  });

  it("a forged root in the database is reported against its leaves and the ledger", async () => {
    const [b] = await owner<{ seq: number; root: string }[]>`SELECT seq, root FROM es.anchor_batches WHERE tenant_id = ${T2} ORDER BY seq LIMIT 1`;
    await owner`UPDATE es.anchor_batches SET root = ${"2".repeat(64)} WHERE tenant_id = ${T2} AND seq = ${b!.seq}`;
    try {
      const p = (await anchorer.verify(T2)).problems.join("\n");
      expect(p).toMatch(/root does not match its leaves/);
      expect(p).toMatch(/the ledger records a different root/);
    } finally {
      await owner`UPDATE es.anchor_batches SET root = ${b!.root} WHERE tenant_id = ${T2} AND seq = ${b!.seq}`;
    }
  });

  it("a ledger record that disagrees, or is missing, is reported", async () => {
    const key = [...ledger.anchors.keys()].find((k) => k.includes(`\u0000${T2}\u0000`))!;
    const saved = ledger.anchors.get(key)!;
    ledger.anchors.set(key, { ...saved, root: "3".repeat(64) });
    expect((await anchorer.verify(T2)).problems.join()).toMatch(/the ledger records a different root/);
    ledger.anchors.delete(key);
    expect((await anchorer.verify(T2)).problems.join()).toMatch(/is not on the ledger/);
    ledger.anchors.set(key, saved);
    expect((await anchorer.verify(T2)).problems).toEqual([]);
  });

  it("anchors are bound to the deployment namespace: the same ledger checked under another namespace finds nothing", async () => {
    const other = new Anchorer({ sql: owner, provider: ledger, namespace: "another-cell" });
    expect((await other.verify(T)).problems.join()).toMatch(/not on the ledger/);
  });
});
