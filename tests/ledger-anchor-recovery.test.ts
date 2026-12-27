/**
 * INT-ANCHOR-01 recovery: a ledger that loses its channel or chaincode (its Docker volumes were removed)
 * must not be retried and logged every pass, and anchors it lost are recorded again once it is back,
 * but only when the database's batches still match the event store.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { uuid } from "@kuber/contracts";
import { MemoryKms } from "@kuber/crypto";
import { Anchorer, MemoryAnchorProvider, explainLedgerError } from "@kuber/anchor";
import type { Cell } from "@kuber/core";
import { enrol, startCell } from "./helpers.ts";

const T = "rec", B = "main", OWNER = "owner:rec", NS = "recovery-cell";
let cell: Cell, stop: () => Promise<void>, owner: postgres.Sql, sys: postgres.Sql;
let n = 0;
const post = () => cell.gl.execute(T, B, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-10-01", narration: `journal ${++n}`,
  lines: [{ accountId: "LIVING", amount: String(100 + n), dimensions: {} }, { accountId: "BANK", amount: String(-(100 + n)), dimensions: {} }] }, { principal: OWNER });

/** A ledger whose chaincode is missing until `fixed`. */
class BrokenLedger extends MemoryAnchorProvider {
  broken = true;
  calls = 0;
  private fail() { this.calls++; if (this.broken) throw new Error("9 FAILED_PRECONDITION: No metadata was found for chaincode kuber-anchor in channel kuber"); }
  override async record(a: Parameters<MemoryAnchorProvider["record"]>[0]) { this.fail(); return super.record(a); }
  override async headSeq(ns: string, t: string) { this.fail(); return super.headSeq(ns, t); }
  override async fetch(ns: string, t: string, seq: number) { this.fail(); return super.fetch(ns, t, seq); }
}

beforeAll(async () => {
  const f = await startCell({ value: "2026-10-25" }, { kms: new MemoryKms() });
  ({ cell, stop } = f);
  owner = postgres(f.db.ownerUrl, { max: 2, onnotice: () => undefined });
  sys = postgres(f.db.systemUrl, { max: 2, onnotice: () => undefined });
  await enrol(cell, T, [OWNER]);
  await cell.gl.openBook(T, B, T, "individual", OWNER);
  for (let i = 0; i < 3; i++) await post();
});
afterAll(async () => { await sys.end(); await owner.end(); await stop(); });

describe("ledger without its chaincode", () => {
  it("explains Fabric's missing-chaincode error", () => {
    expect(explainLedgerError("No metadata was found for chaincode kuber-anchor in channel kuber")).toMatch(/ledger-init service recreates them/);
    expect(explainLedgerError("ledger unavailable")).toBe("ledger unavailable");
  });

  it("backs off and logs a failing tenant once per change or doubling, then recovers when the chaincode is back", async () => {
    let now = 0;
    const logs: Record<string, unknown>[] = [];
    const ledger = new BrokenLedger();
    const a = new Anchorer({ sql: sys, provider: ledger, namespace: NS, log: (l) => logs.push(l), now: () => now, maxBackoffMs: 8 * 60_000 });
    (a as unknown as { intervalMs: number }).intervalMs = 60_000;
    let attempted = 0;
    // Scheduled passes every minute for an hour.
    for (let minute = 0; minute < 60; minute++) {
      now = minute * 60_000;
      const r = await a.runOnce(undefined, { scheduled: true });
      if (!r.deferred) attempted++;
    }
    // Backoff 1, 2, 4, 8, 8, 8 ... minutes: far fewer than 60 tries, and few log lines.
    expect(attempted).toBeLessThan(12);
    const failures = logs.filter((l) => l.anchor === "record_failed");
    expect(failures.length).toBeLessThanOrEqual(5);
    expect(String(failures[0]!.error)).toMatch(/ledger-init/);
    expect(a.backoffs()[0]).toMatchObject({ tenant: T });
    const [p] = await sys<{ state: string; last_error: string }[]>`SELECT state, last_error FROM es.anchor_batches WHERE tenant_id = ${T}`;
    expect(p!.state).toBe("pending");

    // An operator's pass ignores the backoff; once the chaincode is back the tenant recovers.
    ledger.broken = false;
    const r = await a.runOnce(T);
    expect(r.anchored).toBe(1);
    expect(logs.at(-1)).toMatchObject({ anchor: "recovered", tenant: T });
    expect(a.backoffs()).toEqual([]);
    expect((await a.verify(T)).problems).toEqual([]);
  });
});

describe("ledger that lost anchors", () => {
  it("records the lost batches again, in order, keeping the first transaction id", async () => {
    const first = new MemoryAnchorProvider();
    const a1 = new Anchorer({ sql: sys, provider: first, namespace: NS });
    expect((await a1.runOnce(T)).restored).toBe(1);   // batch 1 was anchored on the earlier ledger
    await post();
    await a1.runOnce(T);
    const before = await sys<{ seq: number; tx_id: string }[]>`SELECT seq, tx_id FROM es.anchor_batches WHERE tenant_id = ${T} ORDER BY seq`;
    expect(before.length).toBeGreaterThanOrEqual(2);

    // The ledger's volumes are removed: a fresh, empty ledger. Verification sees the anchors are gone.
    const wiped = new MemoryAnchorProvider();
    const logs: Record<string, unknown>[] = [];
    const a2 = new Anchorer({ sql: sys, provider: wiped, namespace: NS, log: (l) => logs.push(l) });
    expect((await a2.verify(T)).problems.join()).toMatch(/is not on the ledger/);

    await post();
    const r = await a2.runOnce(T);
    expect(r.restored).toBe(before.length);
    expect(r.anchored).toBe(1);
    expect(logs.find((l) => l.anchor === "ledger_restored")).toMatchObject({ tenant: T, from_seq: 1, to_seq: before.length });
    const after = await sys<{ seq: number; tx_id: string; first_tx_id: string | null; reanchor_count: number; reanchored_at: Date | null }[]>`
      SELECT seq, tx_id, first_tx_id, reanchor_count, reanchored_at FROM es.anchor_batches WHERE tenant_id = ${T} ORDER BY seq`;
    for (const b of before) {
      const row = after.find((x) => x.seq === b.seq)!;
      // Batch 1 was already recorded again once (onto the second ledger), so it keeps its very first transaction.
      if (b.seq > 1) expect(row.first_tx_id).toBe(b.tx_id);
      expect(row.first_tx_id).toBeTruthy();
      expect(row.reanchor_count).toBe(b.seq === 1 ? 2 : 1);
      expect(row.reanchored_at).not.toBeNull();
    }
    const v = await a2.verify(T);
    expect(v.problems).toEqual([]);
    expect(v.reanchoredBatches).toBe(before.length);
    // Nothing more to restore on the next pass.
    expect((await a2.runOnce(T)).restored).toBe(0);
  });

  it("refuses to re-anchor batches whose events were rewritten while the ledger was gone", async () => {
    const wiped = new MemoryAnchorProvider();
    const a = new Anchorer({ sql: sys, provider: wiped, namespace: NS });
    const [e] = await owner<{ stream_id: string; stream_version: number }[]>`
      SELECT l.stream_id, l.stream_version FROM es.anchor_leaves l WHERE l.tenant_id = ${T} AND l.seq = 1 LIMIT 1`;
    await owner.begin(async (t) => {
      await t`ALTER TABLE es.events DISABLE TRIGGER events_append_only`;
      await t`UPDATE es.events SET link = repeat('a', 64) WHERE stream_id = ${e!.stream_id} AND stream_version = ${e!.stream_version}`;
      await t`ALTER TABLE es.events ENABLE TRIGGER events_append_only`;
    });
    const r = await a.runOnce(T);
    expect(r.restored).toBe(0);
    expect(r.errors.join()).toMatch(/not restoring anchors: .*rewritten after it was anchored/);
    expect(await wiped.headSeq(NS, T)).toBe(0);
  });
});
