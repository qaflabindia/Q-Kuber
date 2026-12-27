/**
 * GASTI recorder: writes one signed agent trust receipt per Q-Kuber event to the distributed ledger (the LENS
 * design, see gasti.ts and gasti-map.ts).
 *
 * Each pass, on the system connection (the only role that may write receipts), one core instance at a time:
 *   1. receipts already written but not yet on the ledger are submitted first, in the order they were written,
 *      so a task's chain reaches the ledger in order;
 *   2. events after the cursor (and events another caller is waiting on) become receipts: mapped, chained to
 *      their task's previous receipt, signed with the acting agent's DID (Veramo), and stored as pending in the
 *      same transaction that moves the cursor;
 *   3. those receipts are submitted in batches, one ledger transaction each, and marked anchored.
 *
 * A receipt row is written before its ledger call, so a crash in between loses nothing: the retry finds the
 * receipt on the ledger (same id, same hash) and adopts its transaction. A failed submission is retried with
 * exponential backoff and never skipped: the next receipts wait behind it.
 *
 * Signatures: an agent's receipt is signed by that agent's DID (or its orchestrated task's DID); a person's by
 * the workspace's GASTI issuer DID, with the hash of the person's passkey assertion when the event carries one.
 * Events recorded before GASTI started are signed by the issuer and marked `backfill`, because no agent signed
 * them at the time.
 */
import { createHash } from "node:crypto";
import type { Sql } from "postgres";
import { ISSUER_SUBJECT, type AgentIdentities } from "./did.ts";
import { receiptArgs, receiptFromArgs, receiptHash, signingHash, type TrustLedger, type TrustStateTransitionInput } from "./gasti.ts";
import { mapEvent, taskOf, type GastiEvent } from "./gasti-map.ts";
import { GASTI_ERRATA } from "./gasti-errata.ts";

export interface GastiOptions {
  sql: Sql;
  ledger: TrustLedger;
  identities: AgentIdentities;
  /** The event's data, or null when it cannot be opened (a crypto-shredded workspace). */
  open(ev: GastiEvent & { data: unknown }): Promise<Record<string, unknown> | null>;
  /** Receipts per ledger transaction (default 200). */
  batchSize?: number;
  /** Events younger than this wait for the next pass, so a transaction that commits late is not skipped (default 3 s). */
  lagMs?: number;
  maxBackoffMs?: number;
  log?: (line: Record<string, unknown>) => void;
  now?: () => number;
  /** Receipts anchored with a wrong datasetHash: receipt id -> the event digest to check instead (default GASTI_ERRATA). */
  errata?: Readonly<Record<string, string>>;
}

export interface GastiPass { built: number; anchored: number; pending: number; error: string | null }

export interface GastiVerification {
  events: number; receipts: number; anchored: number; pending: number;
  /** Events up to the cursor with no receipt. */
  missing: number;
  checked: number; signaturesChecked: number;
  problems: string[];
}

interface ReceiptRow { receipt_id: string; tenant_id: string; task_id: string; seq: number; global_position: string; args: string[];
  receipt_hash: string; parent_hash: string; state: string; tx_id: string | null; attempts: number }

const LOCK = 0x6b756272; // "kubr": one recorder pass at a time across core instances
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export class GastiRecorder {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<GastiPass> | null = null;
  private again = false;
  private readonly wanted = new Set<string>();
  private readonly unsignedTenants = new Set<string>();
  private failures = 0;
  private until = 0;
  private lastError: string | null = null;
  readonly batchSize: number;

  constructor(private readonly o: GastiOptions) { this.batchSize = Math.min(o.batchSize ?? 200, 500); }

  private now() { return this.o.now?.() ?? Date.now(); }
  private log(l: Record<string, unknown>) { this.o.log?.({ gasti: true, ...l }); }

  start(intervalMs = 5000) {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.pass().catch(() => undefined); }, intervalMs);
    this.timer.unref?.();
  }

  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  /** Run a pass now (or right after the one in flight). */
  pass(): Promise<GastiPass> {
    if (this.running) { this.again = true; return this.running; }
    this.running = this.run().finally(() => {
      this.running = null;
      if (this.again) { this.again = false; void this.pass().catch(() => undefined); }
    });
    return this.running;
  }

  /**
   * Wait until the receipt of this event is on the ledger (must-anchor actions: an irreversible agent tool runs
   * only after its TOOL_INVOCATION receipt is). Returns the ledger transaction, or null on timeout.
   */
  async awaitAnchored(eventId: string, timeoutMs = 30_000): Promise<{ txId: string } | null> {
    this.wanted.add(eventId);
    const deadline = this.now() + timeoutMs;
    try {
      while (this.now() < deadline) {
        this.until = 0;   // a person is waiting: do not sit out the backoff
        await this.pass().catch(() => undefined);
        const [r] = await this.o.sql<{ tx_id: string | null }[]>`SELECT tx_id FROM es.gasti_receipts WHERE receipt_id = ${eventId}`;
        if (r?.tx_id) return { txId: r.tx_id };
        await new Promise((res) => setTimeout(res, 250));
      }
      return null;
    } finally { this.wanted.delete(eventId); }
  }

  private async run(): Promise<GastiPass> {
    if (this.now() < this.until) return { built: 0, anchored: 0, pending: -1, error: this.lastError };
    const conn = await this.o.sql.reserve();
    try {
      const [l] = await conn<{ ok: boolean }[]>`SELECT pg_try_advisory_lock(${LOCK}) AS ok`;
      if (!l?.ok) return { built: 0, anchored: 0, pending: -1, error: null };
      try {
        let anchored = await this.submitPending();
        const built = await this.build();
        anchored += await this.submitPending();
        const [p] = await this.o.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM es.gasti_receipts WHERE state = 'pending'`;
        if (this.failures) this.log({ recovered: true, after: this.failures });
        this.failures = 0; this.lastError = null;
        return { built, anchored, pending: p!.n, error: null };
      } catch (e) {
        const msg = (e as Error).message;
        this.failures++;
        const wait = Math.min(1000 * 2 ** Math.min(this.failures, 16), this.o.maxBackoffMs ?? 15 * 60_000);
        this.until = this.now() + wait;
        if (msg !== this.lastError || (this.failures & (this.failures - 1)) === 0) this.log({ error: msg, failures: this.failures, retryInMs: wait });
        this.lastError = msg;
        return { built: 0, anchored: 0, pending: -1, error: msg };
      } finally { await conn`SELECT pg_advisory_unlock(${LOCK})`; }
    } finally { conn.release(); }
  }

  /** Submit pending receipts in write order; returns how many reached the ledger. */
  private async submitPending(): Promise<number> {
    let done = 0;
    for (;;) {
      const rows = await this.o.sql<ReceiptRow[]>`
        SELECT receipt_id, tenant_id, task_id, seq, global_position::text, args, receipt_hash, parent_hash, state, tx_id, attempts
        FROM es.gasti_receipts WHERE state = 'pending' ORDER BY ord LIMIT ${this.batchSize}`;
      if (!rows.length) return done;
      let txId: string;
      try { txId = (await this.o.ledger.recordStateTransitions(rows.map((r) => r.args))).txId; }
      catch (e) {
        const adopted = await this.adopt(rows);
        if (adopted) { done += adopted; continue; }
        const msg = (e as Error).message.slice(0, 500);
        await this.o.sql`UPDATE es.gasti_receipts SET attempts = attempts + 1, last_error = ${msg} WHERE receipt_id = ${rows[0]!.receipt_id}`;
        throw e;
      }
      await this.o.sql`UPDATE es.gasti_receipts SET state = 'anchored', tx_id = ${txId}, anchored_at = clock_timestamp(), attempts = attempts + 1, last_error = NULL
        WHERE receipt_id IN ${this.o.sql(rows.map((r) => r.receipt_id))} AND state = 'pending'`;
      done += rows.length;
    }
  }

  /** After a failed submission: receipts the ledger already holds (a lost reply), with the same hash, are adopted in order. */
  private async adopt(rows: ReceiptRow[]): Promise<number> {
    let n = 0;
    for (const r of rows) {
      const on = await this.o.ledger.queryReceipt(r.receipt_id).catch(() => null);
      if (!on) break;
      if (on.receiptHash !== r.receipt_hash) throw new Error(`receipt ${r.receipt_id} on the ledger differs from the one Q-Kuber wrote (ledger ${on.receiptHash}, Q-Kuber ${r.receipt_hash})`);
      await this.o.sql`UPDATE es.gasti_receipts SET state = 'anchored', tx_id = ${on.txId}, anchored_at = clock_timestamp(), attempts = attempts + 1, last_error = NULL
        WHERE receipt_id = ${r.receipt_id} AND state = 'pending'`;
      n++;
    }
    if (n) this.log({ adopted: n });
    return n;
  }

  /** Turn the next events into pending receipts; returns how many. */
  private async build(): Promise<number> {
    const sql = this.o.sql;
    await sql`INSERT INTO es.gasti_cursor (id, position) VALUES (1, 0) ON CONFLICT (id) DO NOTHING`;
    const [c] = await sql<{ position: string; started: Date }[]>`SELECT position::text, started FROM es.gasti_cursor WHERE id = 1`;
    const cursor = c!.position, started = c!.started;
    const wanted = [...this.wanted];
    const lag = `${(this.o.lagMs ?? 3000) / 1000} seconds`;
    // Next events after the cursor, events a caller waits for, and late-committed events just behind the cursor.
    const events = await sql<(GastiEvent & { data: unknown })[]>`
      SELECT e.event_id::text, e.global_position::text, e.tenant_id, e.stream_id, e.stream_version, e.type, e.schema_version,
             e.data, e.meta, e.digest, e.recorded_at
      FROM es.events e
      WHERE ((e.global_position > ${cursor} AND e.recorded_at < clock_timestamp() - ${lag}::interval)
          OR e.event_id::text IN ${sql(wanted.length ? wanted : [""])}
          OR (e.global_position > ${cursor}::bigint - 5000 AND e.global_position <= ${cursor}))
        -- An event put back by a workspace restore keeps its id: its receipt is already written.
        AND NOT EXISTS (SELECT 1 FROM es.gasti_receipts g WHERE g.global_position = e.global_position OR g.receipt_id = e.event_id::text)
      ORDER BY e.global_position LIMIT ${this.batchSize * 5}`;
    if (!events.length) return 0;

    const opened = await Promise.all(events.map((e) => this.o.open(e).catch(() => null)));
    const tasks = [...new Set(events.map((e, i) => taskOf(e, opened[i]!)))];
    const heads = new Map<string, { seq: number; hash: string; newState: string }>();
    for (const h of await sql<{ task_id: string; seq: number; receipt_hash: string; new_state: string }[]>`
      SELECT DISTINCT ON (task_id) task_id, seq, receipt_hash, args->>6 AS new_state FROM es.gasti_receipts
      WHERE task_id IN ${sql(tasks)} ORDER BY task_id, seq DESC`) heads.set(h.task_id, { seq: h.seq, hash: h.receipt_hash, newState: h.new_state });

    const rows: Record<string, unknown>[] = [];
    let maxPos = BigInt(cursor);
    for (const [i, ev] of events.entries()) {
      // A crypto-shredded workspace has no key to make or open an identity: its receipts name the principal instead.
      const data = opened[i]!, did = (s: string) => this.o.identities.did(ev.tenant_id, s).catch(() => s);
      const taskId = taskOf(ev, data), prev = heads.get(taskId) ?? null;
      const base = await mapEvent(ev, data, { did, prev });
      const receipt: TrustStateTransitionInput = { ...base, parentHash: prev?.hash ?? "", signatures: [] };
      receipt.signatures = await this.sign(ev, data, receipt, new Date(ev.recorded_at) < started);
      const args = receiptArgs(receipt), hash = receiptHash(args), seq = (prev?.seq ?? 0) + 1;
      heads.set(taskId, { seq, hash, newState: receipt.newState });
      rows.push({ receipt_id: ev.event_id, tenant_id: ev.tenant_id, task_id: taskId, seq, global_position: ev.global_position,
        event_type: ev.type, receipt_type: receipt.eventType, args: sql.json(args), receipt_hash: hash, parent_hash: receipt.parentHash });
      if (BigInt(ev.global_position) > maxPos && !this.wanted.has(ev.event_id)) maxPos = BigInt(ev.global_position);
    }
    // The cursor moves only over a contiguous run of non-priority events, so none is skipped.
    await sql.begin(async (tx) => {
      await tx`INSERT INTO es.gasti_receipts ${sql(rows as never, "receipt_id", "tenant_id", "task_id", "seq", "global_position", "event_type", "receipt_type", "args", "receipt_hash", "parent_hash")}`;
      await tx`UPDATE es.gasti_cursor SET position = GREATEST(position, ${maxPos.toString()}::bigint) WHERE id = 1`;
    });
    return rows.length;
  }

  private async sign(ev: GastiEvent, data: Record<string, unknown> | null, r: TrustStateTransitionInput, backfill: boolean): Promise<string[]> {
    const claims: Record<string, unknown> = { id: `urn:kuber:gasti:${r.id}`, signingHash: signingHash(r), orgId: r.orgId, taskId: r.taskId,
      eventType: r.eventType, kuberEvent: ev.type, actor: r.actor, maker: r.makerAgent };
    try {
      if (backfill) return [await this.o.identities.sign(ev.tenant_id, ISSUER_SUBJECT, { ...claims, backfill: true, recordedAt: new Date(ev.recorded_at).toISOString() })];
      if (r.actor === "AI_AGENT") {
        const subject = r.makerAgent.startsWith("did:") ? await this.subjectOf(ev, data) : null;
        if (subject) return [await this.o.identities.sign(ev.tenant_id, subject, claims)];
      }
      const passkey = data?.signature ? sha(JSON.stringify(data.signature)) : undefined;
      return [await this.o.identities.sign(ev.tenant_id, ISSUER_SUBJECT, { ...claims, principal: ev.meta.principal, ...(passkey ? { passkeyAssertion: passkey } : {}) })];
    } catch (e) {
      // A shredded workspace has no keys left to sign with; the receipt still goes to the ledger, unsigned.
      if (!this.unsignedTenants.has(ev.tenant_id)) {
        this.unsignedTenants.add(ev.tenant_id);
        this.log({ unsigned: r.id, tenant: ev.tenant_id, reason: (e as Error).message.slice(0, 200), note: "further unsigned receipts of this workspace are not logged" });
      }
      return [];
    }
  }

  /** The identity that made an agent's receipt: the orchestrated task's agent session, or the agent principal. */
  private async subjectOf(ev: GastiEvent, data: Record<string, unknown> | null): Promise<string | null> {
    const task = typeof data?.taskId === "string" && /^[0-9a-f-]{36}$/.test(data.taskId) ? data.taskId : null;
    if (ev.type === "AgentSubtaskSpawned" && typeof data?.parentTaskId === "string") return `task:${data.parentTaskId}`;
    if (task && ["AgentToolInvoked", "AgentTurnRecorded", "OrchestratorTaskChanged", "AgentTaskMessagePosted"].includes(ev.type)) return `task:${task}`;
    if (ev.meta.principal.startsWith("agent:")) return ev.meta.principal;
    return null;
  }

  /** Receipt counts, the oldest pending receipt and the last error. */
  async status() {
    const [s] = await this.o.sql<{ receipts: number; anchored: number; pending: number; oldest: Date | null; position: string | null; events: string | null }[]>`
      SELECT count(*)::int AS receipts, count(*) FILTER (WHERE state = 'anchored')::int AS anchored, count(*) FILTER (WHERE state = 'pending')::int AS pending,
             min(created_at) FILTER (WHERE state = 'pending') AS oldest,
             (SELECT position::text FROM es.gasti_cursor WHERE id = 1) AS position,
             (SELECT max(global_position)::text FROM es.events) AS events
      FROM es.gasti_receipts`;
    return { ledger: this.o.ledger.name, ...s!, lastError: this.lastError, failures: this.failures };
  }

  /**
   * The watchdog's check: every event up to the cursor has a receipt; each checked receipt is on the ledger with
   * the hash Q-Kuber wrote, in the task chain Q-Kuber holds; its datasetHash still matches the event's digest; and its
   * signature verifies against its DID. `full` checks every anchored receipt; otherwise the latest `sample`.
   */
  async verify(opts: { tenant?: string; full?: boolean; sample?: number; verifySignature?: (jwt: string) => Promise<{ verified: boolean; issuer: string | null; subject: Record<string, unknown> | null }> } = {}): Promise<GastiVerification> {
    const sql = this.o.sql, errata = this.o.errata ?? GASTI_ERRATA, problems: string[] = [];
    const t = opts.tenant ?? null;
    const [n] = await sql<{ events: number; receipts: number; anchored: number; pending: number; missing: number }[]>`
      SELECT (SELECT count(*)::int FROM es.events WHERE ${t}::text IS NULL OR tenant_id = ${t}) AS events,
             count(*)::int AS receipts, count(*) FILTER (WHERE state = 'anchored')::int AS anchored, count(*) FILTER (WHERE state = 'pending')::int AS pending,
             (SELECT count(*)::int FROM es.events e WHERE (${t}::text IS NULL OR e.tenant_id = ${t})
                AND e.global_position <= COALESCE((SELECT position FROM es.gasti_cursor WHERE id = 1), 0)
                AND NOT EXISTS (SELECT 1 FROM es.gasti_receipts g WHERE g.global_position = e.global_position OR g.receipt_id = e.event_id::text)) AS missing
      FROM es.gasti_receipts WHERE ${t}::text IS NULL OR tenant_id = ${t}`;
    if (n!.missing) problems.push(`${n!.missing} event(s) up to the cursor have no GASTI receipt`);
    const rows = await sql<(ReceiptRow & { digest: string | null; type: string; event_type: string })[]>`
      SELECT g.receipt_id, g.tenant_id, g.task_id, g.seq, g.global_position::text, g.args, g.receipt_hash, g.parent_hash, g.state, g.tx_id, g.attempts,
             g.event_type, e.digest, e.type
      FROM es.gasti_receipts g LEFT JOIN es.events e ON e.event_id = g.receipt_id::uuid
      WHERE g.state = 'anchored' AND (${t}::text IS NULL OR g.tenant_id = ${t})
      ORDER BY g.ord DESC ${opts.full ? sql`` : sql`LIMIT ${opts.sample ?? 200}`}`;
    // Events a workspace restore rolled back: their receipts stay (the ledger records that they happened).
    const rolledBack = new Set((await sql<{ event_id: string }[]>`SELECT event_id::text FROM backup.restore_removed`.catch(() => [])).map((x) => x.event_id));
    let signaturesChecked = 0;
    const prevOf = new Map<string, ReceiptRow>();
    // The DIDs each workspace's receipts may be signed by: its own GASTI identities, nothing made up elsewhere.
    const dids = new Map<string, Set<string>>();
    if (opts.verifySignature) for (const d of await sql<{ tenant_id: string; did: string }[]>`
      SELECT tenant_id, did FROM es.gasti_identities WHERE ${t}::text IS NULL OR tenant_id = ${t}`) {
      if (!dids.has(d.tenant_id)) dids.set(d.tenant_id, new Set());
      dids.get(d.tenant_id)!.add(d.did);
    }
    for (const r of rows) {
      const where = `receipt ${r.receipt_id} (task ${r.task_id} #${r.seq})`;
      if (receiptHash(r.args) !== r.receipt_hash) problems.push(`${where}: its stored arguments no longer hash to the receipt hash`);
      if (r.type === null) { if (!rolledBack.has(r.receipt_id)) problems.push(`${where}: its event at position ${r.global_position} is gone`); }
      else if (r.type !== r.event_type) problems.push(`${where}: the event at position ${r.global_position} is a ${r.type}, not the ${r.event_type} it vouches for`);
      // A tool invocation carries the event's digest as its policyHash (its datasetHash is the tool input's hash, as LENS).
      // A receipt on the errata list is checked against the digest it should have carried.
      else if (r.digest !== null && (errata[r.receipt_id] ?? r.args[r.args[7] === "TOOL_INVOCATION" ? 14 : 15]) !== r.digest) problems.push(`${where}: the event's digest changed after it was vouched for`);
      const on = await this.o.ledger.queryReceipt(r.receipt_id).catch((e) => { problems.push(`${where}: the ledger could not be read (${(e as Error).message.slice(0, 200)})`); return undefined; });
      if (on === null) problems.push(`${where}: not on the ledger`);
      else if (on) {
        if (on.receiptHash !== r.receipt_hash) problems.push(`${where}: the ledger holds a different receipt`);
        if (on.seq !== r.seq || on.taskId !== r.task_id) problems.push(`${where}: the ledger places it at ${on.taskId} #${on.seq}`);
        if (on.txId !== r.tx_id) problems.push(`${where}: the ledger transaction is ${on.txId}, Q-Kuber recorded ${r.tx_id}`);
      }
      const later = prevOf.get(r.task_id);
      if (later && later.seq === r.seq + 1 && later.parent_hash !== r.receipt_hash) problems.push(`receipt ${later.receipt_id}: does not extend ${r.receipt_id}`);
      prevOf.set(r.task_id, r);
      if (opts.verifySignature) {
        const sigs = JSON.parse(r.args[19]!) as string[];
        for (const jwt of sigs) {
          const v = await opts.verifySignature(jwt);
          signaturesChecked++;
          const expected = signingHash({ ...receiptFromArgs(r.args), signatures: [] });
          const maker = r.args[9]!, checker = r.args[10]!;
          if (!v.verified) problems.push(`${where}: a signature does not verify`);
          else if (v.subject?.signingHash !== expected) problems.push(`${where}: a signature is for a different receipt`);
          else if (!v.issuer || !dids.get(r.tenant_id)?.has(v.issuer)) problems.push(`${where}: signed by ${v.issuer ?? "no one"}, which is not one of the workspace's GASTI identities`);
          // An agent's own action is signed by that agent (or its task's agent session), not attested for it.
          else if (r.args[18] === "AI_AGENT" && v.subject?.backfill !== true && maker.startsWith("did:") && v.issuer !== maker && v.issuer !== checker)
            problems.push(`${where}: an agent's receipt signed by ${v.issuer}, not by the agent ${maker}`);
        }
      }
    }
    return { ...n!, checked: rows.length, signaturesChecked, problems };
  }
}
