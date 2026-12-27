/**
 * Where anchors are recorded. The ledger, not Q-Kuber, enforces that a tenant's anchors form one
 * gap-free chain: anchor `seq` must name the root of anchor `seq - 1` (GENESIS_ROOT for the first).
 */
import { GENESIS_ROOT } from "./merkle.ts";

export interface AnchorRecord {
  namespace: string;
  tenantId: string;
  seq: number;
  root: string;
  prevRoot: string;
  leafCount: number;
}

/** An anchor as the ledger holds it: who submitted it and when the ledger ordered it. */
export interface OnChainAnchor extends AnchorRecord { txId: string; timestamp: string; submitter: string }

export interface AnchorProvider {
  readonly name: string;
  /** Submit and wait for commit; returns the ledger transaction id. Throws when not committed. */
  record(a: AnchorRecord): Promise<{ txId: string }>;
  fetch(namespace: string, tenantId: string, seq: number): Promise<OnChainAnchor | null>;
  /** The tenant's latest anchor sequence on the ledger, 0 when none. */
  headSeq(namespace: string, tenantId: string): Promise<number>;
  close(): Promise<void>;
}

const HEX64 = /^[0-9a-f]{64}$/;

/** The rules the chaincode enforces, shared by the in-memory ledger so tests exercise the same ones. */
export function checkNext(a: AnchorRecord, head: { seq: number; root: string } | null): string | null {
  if (!HEX64.test(a.root) || !HEX64.test(a.prevRoot)) return "root and prevRoot must be 64 lowercase hex characters";
  if (!Number.isInteger(a.leafCount) || a.leafCount < 1) return "leafCount must be a positive integer";
  const expected = head ? head.seq + 1 : 1;
  if (a.seq !== expected) return `anchor ${a.seq} is out of order: the ledger expects ${expected}`;
  if (a.prevRoot !== (head?.root ?? GENESIS_ROOT)) return `anchor ${a.seq} does not extend the ledger's head root`;
  return null;
}

/**
 * In-process ledger for tests and single-process demonstrations. It holds nothing across restarts,
 * so a deployment never selects it (see providerFromEnv).
 */
export class MemoryAnchorProvider implements AnchorProvider {
  readonly name = "memory";
  readonly anchors = new Map<string, OnChainAnchor>();
  private n = 0;
  /** Fail the next `failures` submissions (tests of retry). */
  failures = 0;
  /** Commit on the ledger but report a failure to the caller, as when the reply is lost. */
  loseReplies = 0;

  private key = (ns: string, t: string, seq: number) => `${ns}\u0000${t}\u0000${seq}`;

  async record(a: AnchorRecord) {
    if (this.failures > 0) { this.failures--; throw new Error("ledger unavailable"); }
    const head = await this.headSeq(a.namespace, a.tenantId);
    const prev = head ? this.anchors.get(this.key(a.namespace, a.tenantId, head))! : null;
    const bad = checkNext(a, prev ? { seq: prev.seq, root: prev.root } : null);
    if (bad) throw new Error(bad);
    const txId = `memtx-${++this.n}`;
    this.anchors.set(this.key(a.namespace, a.tenantId, a.seq), { ...a, txId, timestamp: new Date().toISOString(), submitter: "MemoryMSP" });
    if (this.loseReplies > 0) { this.loseReplies--; throw new Error("reply lost after commit"); }
    return { txId };
  }

  async fetch(ns: string, t: string, seq: number) { return this.anchors.get(this.key(ns, t, seq)) ?? null; }

  async headSeq(ns: string, t: string) {
    let s = 0;
    for (const a of this.anchors.values()) if (a.namespace === ns && a.tenantId === t && a.seq > s) s = a.seq;
    return s;
  }

  async close() {}
}
