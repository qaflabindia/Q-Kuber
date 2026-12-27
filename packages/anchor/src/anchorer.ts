/**
 * Anchors every tenant's event-chain heads on a distributed ledger (INT-ANCHOR-01).
 *
 * Each pass, per tenant: the heads (stream, version, link) that moved since the tenant's last batch
 * become the leaves of a Merkle tree; the batch (root, previous root, leaf count) is stored, then
 * recorded on the ledger. A head's link commits to every earlier event of its stream (sealing.ts),
 * so one anchored head anchors that stream's whole history up to it.
 *
 * The batch row is committed before the ledger call, so a crash between the ledger committing and
 * the row being marked never loses the batch: the retry finds the same root on the ledger and adopts
 * its transaction. Batches anchor strictly in sequence; a pending batch blocks the next one.
 *
 * If the ledger loses anchors the database holds (its volumes were wiped and the channel recreated),
 * the anchorer records those batches again, in order, but only after checking each against the event
 * store; the first transaction and the time of the re-recording stay on the batch row.
 *
 * A tenant whose ledger calls fail is retried with exponential backoff (up to maxBackoffMs), and the
 * failure is logged when it starts, when its message changes and at each doubling, not on every pass.
 *
 * Runs on the system connection (kuber_system_scope), which is the only role allowed to write anchors.
 */
import type { Sql, TransactionSql } from "postgres";
import { GENESIS_ROOT, leafData, leafHash, merkleRoot, type Head } from "./merkle.ts";
import type { AnchorProvider } from "./provider.ts";

export interface AnchorerOptions {
  sql: Sql;
  provider: AnchorProvider;
  /** Names this deployment on the ledger, so tenants of different deployments never share a chain. */
  namespace: string;
  /** Most heads in one batch (default 5000); more heads are anchored in further batches of the same pass. */
  maxLeaves?: number;
  log?: (line: Record<string, unknown>) => void;
  /** Longest wait between retries of a tenant whose ledger calls fail (default 30 minutes). */
  maxBackoffMs?: number;
  /** Clock, for tests. */
  now?: () => number;
}

export interface Batch {
  tenant_id: string; seq: number; root: string; prev_root: string; leaf_count: number;
  state: "pending" | "anchored"; provider: string | null; tx_id: string | null; attempts: number;
  last_error: string | null; created_at: Date; anchored_at: Date | null;
  first_tx_id: string | null; reanchored_at: Date | null; reanchor_count: number;
}
export interface Leaf { leaf_index: number; stream_id: string; stream_version: number; link: string }

export interface PassResult {
  tenants: number; created: number; anchored: number; pending: number; errors: string[];
  /** Batches recorded again because the ledger had lost them. */
  restored: number;
  /** Tenants skipped because they are waiting out a retry backoff (scheduled passes only). */
  deferred: number;
}

export interface AnchorVerification {
  tenants: number; batches: number; anchoredBatches: number; leaves: number;
  /** Batches written but not yet on the ledger. */
  pendingBatches: number;
  /** Streams whose current head is beyond their last anchored head (anchoring lag, not tampering). */
  unanchoredStreams: number;
  /** Batches recorded on the ledger again after it lost them (see first_tx_id and reanchored_at). */
  reanchoredBatches: number;
  problems: string[];
}

const LOCK = "kuber.anchor|";

/** Fabric's message when the channel has no committed chaincode of that name, with what fixes it. */
export function explainLedgerError(message: string): string {
  if (/no metadata (was )?found for chaincode|could not get last config for channel|channel .* not found|invalid chain id/i.test(message)) {
    return `${message} (the ledger has no kuber channel or kuber-anchor chaincode, as after its volumes were removed; ` +
      "the ledger-init service recreates them on ./kuber up)";
  }
  return message;
}

interface Backoff { failures: number; until: number; error: string }

export class Anchorer {
  private readonly maxLeaves: number;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> | null = null;
  private intervalMs = 60_000;
  private readonly maxBackoffMs: number;
  private readonly now: () => number;
  private readonly backoff = new Map<string, Backoff>();

  constructor(private readonly o: AnchorerOptions) {
    if (!o.namespace || o.namespace.includes("|")) throw new Error("anchor namespace must be non-empty and contain no '|'");
    this.maxLeaves = o.maxLeaves ?? 5000;
    this.maxBackoffMs = o.maxBackoffMs ?? 30 * 60_000;
    this.now = o.now ?? Date.now;
  }

  /** Tenants currently waiting out a retry backoff, with their last error. */
  backoffs(): { tenant: string; failures: number; retryInMs: number; error: string }[] {
    const now = this.now();
    return [...this.backoff].map(([tenant, b]) => ({ tenant, failures: b.failures, retryInMs: Math.max(0, b.until - now), error: b.error }));
  }

  private failed(tenantId: string, message: string) {
    const prev = this.backoff.get(tenantId);
    const failures = (prev?.failures ?? 0) + 1;
    const delay = Math.min(this.intervalMs * 2 ** (failures - 1), this.maxBackoffMs);
    this.backoff.set(tenantId, { failures, until: this.now() + delay, error: message });
    // Log when the failure starts, when its message changes and at each doubling: not on every pass.
    if (!prev || prev.error !== message || (failures & (failures - 1)) === 0) {
      this.o.log?.({ anchor: "record_failed", tenant: tenantId, failures, retry_in_s: Math.round(delay / 1000), error: message });
    }
  }

  private succeeded(tenantId: string) {
    const prev = this.backoff.get(tenantId);
    if (!prev) return;
    this.backoff.delete(tenantId);
    this.o.log?.({ anchor: "recovered", tenant: tenantId, after_failures: prev.failures });
  }

  get provider() { return this.o.provider; }
  get namespace() { return this.o.namespace; }

  /** Tenants that have chained events. */
  private async tenants(only?: string): Promise<string[]> {
    if (only) return [only];
    return (await this.o.sql<{ tenant_id: string }[]>`SELECT DISTINCT tenant_id FROM es.events WHERE link IS NOT NULL ORDER BY 1`).map((r) => r.tenant_id);
  }

  /**
   * One pass over every tenant (or one): restore anchors the ledger lost, create batches for moved heads
   * and anchor every pending batch. A scheduled pass skips tenants that are waiting out a retry backoff;
   * an operator's pass (anchor-run) always tries.
   */
  async runOnce(tenantId?: string, opts: { scheduled?: boolean } = {}): Promise<PassResult> {
    const res: PassResult = { tenants: 0, created: 0, anchored: 0, pending: 0, errors: [], restored: 0, deferred: 0 };
    for (const t of await this.tenants(tenantId)) {
      res.tenants++;
      const wait = this.backoff.get(t);
      if (opts.scheduled && wait && wait.until > this.now()) { res.deferred++; continue; }
      let failure: string | null = null;
      try {
        res.restored += await this.restoreLedger(t);
        for (;;) {
          const before = await this.anchorPending(t);
          res.anchored += before.anchored;
          if (before.blocked) { res.pending++; failure = before.error; break; }
          const created = await this.createBatch(t);
          if (!created) break;
          res.created++;
          if (created < this.maxLeaves) {
            const after = await this.anchorPending(t);
            res.anchored += after.anchored;
            if (after.blocked) { res.pending++; failure = after.error; }
            break;
          }
        }
      } catch (e) {
        failure = explainLedgerError((e as Error).message.slice(0, 500));
        res.errors.push(`${t}: ${failure}`);
      }
      if (failure) this.failed(t, failure);
      else this.succeeded(t);
    }
    return res;
  }

  /**
   * When the ledger holds fewer of the tenant's anchors than the database has recorded as anchored
   * (the ledger was wiped and recreated), record the missing batches again, in order. Each one is first
   * checked against the event store (its leaves are the stored links, its root recomputes, it names the
   * previous root), so a database changed while the ledger was gone is refused, not re-anchored.
   * Returns how many batches were recorded again.
   */
  private async restoreLedger(tenantId: string): Promise<number> {
    const [last] = await this.o.sql<{ seq: number | null }[]>`
      SELECT max(seq) AS seq FROM es.anchor_batches WHERE tenant_id = ${tenantId} AND state = 'anchored'`;
    const known = last?.seq ?? 0;
    if (!known) return 0;
    const head = await this.o.provider.headSeq(this.o.namespace, tenantId);
    if (head >= known) return 0;
    return this.o.sql.begin(async (t) => {
      if (!(await this.lock(t, tenantId))) return 0;
      const batches = await t<Batch[]>`
        SELECT * FROM es.anchor_batches WHERE tenant_id = ${tenantId} AND seq >= ${Math.max(head, 1)} AND seq <= ${known} ORDER BY seq`;
      if (head > 0) {
        const [h] = batches;
        const onChain = await this.o.provider.fetch(this.o.namespace, tenantId, head);
        if (!h || h.seq !== head || !onChain || onChain.root !== h.root) {
          throw new Error(`not restoring anchors: the ledger's anchor ${head} does not match the database's batch ${head}`);
        }
      }
      const missing = batches.filter((b) => b.seq > head);
      if (missing.length !== known - head) throw new Error(`not restoring anchors: batches ${head + 1} to ${known} are not all in the database`);
      if (missing.some((b) => b.state !== "anchored")) throw new Error("not restoring anchors: a pending batch lies before the last anchored one");
      let prev = head > 0 ? batches[0]!.root : GENESIS_ROOT;
      for (const b of missing) {
        const problems = await this.checkBatch(t, tenantId, b, prev);
        if (problems.length) throw new Error(`not restoring anchors: ${problems[0]}`);
        prev = b.root;
      }
      this.o.log?.({ anchor: "ledger_restore_started", tenant: tenantId, ledger_head: head, database_head: known });
      for (const b of missing) {
        const rec = { namespace: this.o.namespace, tenantId, seq: b.seq, root: b.root, prevRoot: b.prev_root, leafCount: b.leaf_count };
        let txId: string;
        try {
          txId = (await this.o.provider.record(rec)).txId;
        } catch (e) {
          const onChain = await this.o.provider.fetch(this.o.namespace, tenantId, b.seq).catch(() => null);
          if (!onChain || onChain.root !== b.root || onChain.prevRoot !== b.prev_root || onChain.leafCount !== b.leaf_count) throw e;
          txId = onChain.txId;
        }
        await t`UPDATE es.anchor_batches SET first_tx_id = coalesce(first_tx_id, tx_id), tx_id = ${txId}, provider = ${this.o.provider.name},
                  reanchored_at = clock_timestamp(), reanchor_count = reanchor_count + 1
                WHERE tenant_id = ${tenantId} AND seq = ${b.seq}`;
      }
      this.o.log?.({ anchor: "ledger_restored", tenant: tenantId, batches: missing.length, from_seq: head + 1, to_seq: known });
      return missing.length;
    }) as Promise<number>;
  }

  /** Database-side checks of one batch: its leaves are complete and still the stored links, and its root recomputes. */
  private async checkBatch(q: Sql | TransactionSql, tenantId: string, b: Batch, prevRoot: string): Promise<string[]> {
    const problems: string[] = [];
    if (b.prev_root !== prevRoot) problems.push(`anchor batch ${b.seq} does not name the previous batch's root`);
    // ORG-13: an anchored event a workspace restore rolled back is recorded (stream, version, link) in
    // backup.restore_removed; its absence, or a different event now at that version, is that restore, not tampering.
    const leaves = await q<(Leaf & { stored: string | null; restored: string | null })[]>`
      SELECT l.leaf_index, l.stream_id, l.stream_version, l.link, e.link AS stored,
             (SELECT r.restore_id::text FROM backup.restore_removed r WHERE r.stream_id = l.stream_id AND r.stream_version = l.stream_version
                AND r.link = l.link LIMIT 1) AS restored
      FROM es.anchor_leaves l LEFT JOIN es.events e ON e.stream_id = l.stream_id AND e.stream_version = l.stream_version
      WHERE l.tenant_id = ${tenantId} AND l.seq = ${b.seq} ORDER BY l.leaf_index`;
    if (leaves.length !== b.leaf_count || leaves.some((l, j) => l.leaf_index !== j)) problems.push(`anchor batch ${b.seq}: leaves missing or out of order`);
    for (const l of leaves) {
      if (l.restored !== null && l.stored !== l.link) continue;
      if (l.stored === null) problems.push(`${l.stream_id}#${l.stream_version}: anchored event is missing from the event store`);
      else if (l.stored !== l.link) problems.push(`${l.stream_id}#${l.stream_version}: event chain was rewritten after it was anchored`);
    }
    if (leaves.length && merkleRoot(leaves.map((l) => leafHash(leafData(this.o.namespace, tenantId, { streamId: l.stream_id, version: l.stream_version, link: l.link })))) !== b.root) {
      problems.push(`anchor batch ${b.seq}: root does not match its leaves`);
    }
    return problems;
  }

  /** Under the tenant lock: store the next batch from heads that moved. Returns its leaf count (0: nothing moved, or locked). */
  private async createBatch(tenantId: string): Promise<number> {
    return this.o.sql.begin(async (t) => {
      if (!(await this.lock(t, tenantId))) return 0;
      if ((await t`SELECT 1 FROM es.anchor_batches WHERE tenant_id = ${tenantId} AND state = 'pending' LIMIT 1`).length) return 0;
      const heads = await t<{ stream_id: string; stream_version: number; link: string }[]>`
        WITH heads AS (
          SELECT DISTINCT ON (stream_id) stream_id, stream_version, link
          FROM es.events WHERE tenant_id = ${tenantId} AND link IS NOT NULL
          ORDER BY stream_id, stream_version DESC),
        anchored AS (
          SELECT stream_id, max(stream_version) AS v FROM es.anchor_leaves WHERE tenant_id = ${tenantId} GROUP BY stream_id)
        SELECT h.stream_id, h.stream_version, h.link FROM heads h LEFT JOIN anchored a USING (stream_id)
        WHERE a.v IS NULL OR h.stream_version > a.v
        ORDER BY h.stream_id LIMIT ${this.maxLeaves}`;
      if (!heads.length) return 0;
      const [last] = await t<{ seq: number; root: string }[]>`
        SELECT seq, root FROM es.anchor_batches WHERE tenant_id = ${tenantId} ORDER BY seq DESC LIMIT 1`;
      const seq = (last?.seq ?? 0) + 1, prevRoot = last?.root ?? GENESIS_ROOT;
      const leaves = heads.map((h) => ({ streamId: h.stream_id, version: h.stream_version, link: h.link }));
      const root = merkleRoot(leaves.map((h) => leafHash(leafData(this.o.namespace, tenantId, h))));
      await t`INSERT INTO es.anchor_batches (tenant_id, seq, root, prev_root, leaf_count)
              VALUES (${tenantId}, ${seq}, ${root}, ${prevRoot}, ${leaves.length})`;
      await t`INSERT INTO es.anchor_leaves ${t(leaves.map((h, i) => ({
        tenant_id: tenantId, seq, leaf_index: i, stream_id: h.streamId, stream_version: h.version, link: h.link })))}`;
      return leaves.length;
    }) as Promise<number>;
  }

  /** Under the tenant lock: record pending batches in order. `blocked` when one could not be recorded. */
  private async anchorPending(tenantId: string): Promise<{ anchored: number; blocked: boolean; error: string | null }> {
    return this.o.sql.begin(async (t) => {
      if (!(await this.lock(t, tenantId))) return { anchored: 0, blocked: true, error: null };
      const pending = await t<Batch[]>`SELECT * FROM es.anchor_batches WHERE tenant_id = ${tenantId} AND state = 'pending' ORDER BY seq`;
      let anchored = 0;
      for (const b of pending) {
        const rec = { namespace: this.o.namespace, tenantId, seq: b.seq, root: b.root, prevRoot: b.prev_root, leafCount: b.leaf_count };
        let txId: string;
        try {
          txId = (await this.o.provider.record(rec)).txId;
        } catch (e) {
          // The ledger may have committed and the reply been lost: adopt the transaction if the root matches.
          const onChain = await this.o.provider.fetch(this.o.namespace, tenantId, b.seq).catch(() => null);
          if (onChain && onChain.root === b.root && onChain.prevRoot === b.prev_root && onChain.leafCount === b.leaf_count) {
            txId = onChain.txId;
          } else {
            const msg = explainLedgerError((e as Error).message.slice(0, 500));
            await t`UPDATE es.anchor_batches SET attempts = attempts + 1, last_error = ${msg} WHERE tenant_id = ${tenantId} AND seq = ${b.seq}`;
            return { anchored, blocked: true, error: `anchor batch ${b.seq}: ${msg}` };
          }
        }
        await t`UPDATE es.anchor_batches SET state = 'anchored', provider = ${this.o.provider.name}, tx_id = ${txId},
                  attempts = attempts + 1, last_error = NULL, anchored_at = clock_timestamp()
                WHERE tenant_id = ${tenantId} AND seq = ${b.seq}`;
        anchored++;
      }
      return { anchored, blocked: false, error: null };
    }) as Promise<{ anchored: number; blocked: boolean; error: string | null }>;
  }

  private async lock(t: TransactionSql, tenantId: string): Promise<boolean> {
    const [r] = await t<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtextextended(${LOCK + tenantId}, 0)) AS ok`;
    return r!.ok;
  }

  /**
   * Check every batch against the event store and the ledger: the batch chain is gap-free and linked;
   * each anchored leaf's link is still the stored link at that version (no event rewritten or removed);
   * each root recomputes from its leaves; the ledger holds the same root, previous root and leaf count;
   * and the ledger holds no anchor the database has lost.
   */
  async verify(tenantId?: string): Promise<AnchorVerification> {
    const v: AnchorVerification = { tenants: 0, batches: 0, anchoredBatches: 0, leaves: 0, pendingBatches: 0, unanchoredStreams: 0, reanchoredBatches: 0, problems: [] };
    const tenants = tenantId ? [tenantId] : (await this.o.sql<{ tenant_id: string }[]>`
      SELECT tenant_id FROM es.events WHERE link IS NOT NULL UNION SELECT tenant_id FROM es.anchor_batches ORDER BY 1`).map((r) => r.tenant_id);
    for (const t of tenants) {
      v.tenants++;
      const p = (s: string) => v.problems.push(`${t}: ${s}`);
      const batches = await this.o.sql<Batch[]>`SELECT * FROM es.anchor_batches WHERE tenant_id = ${t} ORDER BY seq`;
      let prev = GENESIS_ROOT;
      for (const [i, b] of batches.entries()) {
        v.batches++;
        if (b.seq !== i + 1) p(`anchor batch ${i + 1} is missing (found ${b.seq} next)`);
        for (const problem of await this.checkBatch(this.o.sql, t, b, prev)) p(problem);
        prev = b.root;
        v.leaves += b.leaf_count;
        if (b.state === "pending") { v.pendingBatches++; continue; }
        v.anchoredBatches++;
        if (b.reanchor_count > 0) v.reanchoredBatches++;
        const onChain = await this.o.provider.fetch(this.o.namespace, t, b.seq);
        if (!onChain) p(`anchor batch ${b.seq} (tx ${b.tx_id}) is not on the ledger`);
        else if (onChain.root !== b.root || onChain.prevRoot !== b.prev_root || onChain.leafCount !== b.leaf_count || onChain.tenantId !== t) {
          p(`anchor batch ${b.seq}: the ledger records a different root, previous root or leaf count`);
        }
      }
      const head = await this.o.provider.headSeq(this.o.namespace, t);
      const known = batches.length ? batches[batches.length - 1]!.seq : 0;
      if (head > known) p(`the ledger holds ${head - known} anchor(s) after batch ${known} that the database no longer has`);
      const [u] = await this.o.sql<{ n: number }[]>`
        WITH heads AS (SELECT stream_id, max(stream_version) AS v FROM es.events WHERE tenant_id = ${t} AND link IS NOT NULL GROUP BY stream_id),
        anchored AS (SELECT l.stream_id, max(l.stream_version) AS v FROM es.anchor_leaves l
                     JOIN es.anchor_batches b ON b.tenant_id = l.tenant_id AND b.seq = l.seq AND b.state = 'anchored'
                     WHERE l.tenant_id = ${t} GROUP BY l.stream_id)
        SELECT count(*)::int AS n FROM heads h LEFT JOIN anchored a USING (stream_id) WHERE a.v IS NULL OR h.v > a.v`;
      v.unanchoredStreams += u!.n;
    }
    return v;
  }

  /** Aggregates for monitoring: no tenant appears. */
  async status(): Promise<{ pendingBatches: number; oldestPendingSeconds: number; anchoredBatches: number; maxAttempts: number }> {
    const [r] = await this.o.sql<{ pending: number; oldest: number | null; anchored: number; attempts: number | null }[]>`
      SELECT count(*) FILTER (WHERE state = 'pending')::int AS pending,
             extract(epoch FROM now() - min(created_at) FILTER (WHERE state = 'pending'))::float8 AS oldest,
             count(*) FILTER (WHERE state = 'anchored')::int AS anchored,
             max(attempts) FILTER (WHERE state = 'pending')::int AS attempts
      FROM es.anchor_batches`;
    return { pendingBatches: r!.pending, oldestPendingSeconds: Math.max(0, r!.oldest ?? 0), anchoredBatches: r!.anchored, maxAttempts: r!.attempts ?? 0 };
  }

  /** Run a pass every `intervalMs` until stop(). Passes never overlap. */
  start(intervalMs: number): void {
    if (this.timer) return;
    this.intervalMs = intervalMs;
    const tick = () => {
      this.running = this.runOnce(undefined, { scheduled: true })
        // Failures are logged per tenant with backoff (failed()); a pass is logged only when it restored anchors.
        .then((r) => { if (r.restored) this.o.log?.({ anchor: "pass", ...r, errors: r.errors.length }); })
        .catch((e) => this.o.log?.({ anchor: "pass_failed", error: (e as Error).message }))
        .finally(() => { this.running = null; if (this.timer) this.timer = setTimeout(tick, intervalMs); });
    };
    this.timer = setTimeout(tick, Math.min(intervalMs, 5_000));
  }

  async stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running;
  }
}
