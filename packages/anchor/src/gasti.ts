/**
 * GASTI agent trust receipts (Governed Autonomous State Transition Infrastructure), the LENS agentic trust
 * layer on Q-Kuber's ledger. One receipt per event Q-Kuber records: manual work, supervised (agent with a person)
 * and autonomous (orchestrated) work, human-agent and agent-agent interactions.
 *
 * The receipt is LENS's `TrustStateTransitionInput` and goes to the chaincode as LENS's 23 positional
 * arguments (`RecordStateTransition`, see ledger/chaincode/kuber-anchor/gasti.go). The ledger enforces what
 * no Q-Kuber instance or agent can undo: a receipt is written once, and the receipts of a task form a gap-free
 * chain (`parentHash` must be the hash of the task's latest receipt, "" for the first).
 *
 * receiptHash = sha256 over the 23 arguments as submitted, each preceded by its byte length (8 bytes, big
 * endian). The signatures argument holds Veramo JWT credentials over the signing hash: the receipt hash with
 * `signatures` set to [].
 */
import { createHash } from "node:crypto";

/** LENS's ledger event catalogue; any other value is the Q-Kuber event type the receipt stands for. */
export type LedgerEventType =
  | "AUTHORITY_DELEGATION" | "MAKER_CLAIM" | "MAKER_SUBMISSION" | "CHECKER_APPROVAL" | "CHECKER_REJECTION"
  | "AGENT_SPAWNED" | "TOOL_INVOCATION" | "SESSION_SEALED" | "STEP_SIPOC_LOGGED"
  | (string & {});

export type RiskLevel = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
export type Actor = "AI_AGENT" | "HUMAN_PROXY";
/** How the work was done: by a person alone, by an agent with a person, or by an orchestrated agent. */
export type InteractionMode = "MANUAL" | "SUPERVISED" | "AUTONOMOUS";

/** LENS's receipt, field for field. */
export interface TrustStateTransitionInput {
  id: string; orgId: string; taskId: string; sessionHex: string; delegationId: string;
  previousState: string; newState: string; eventType: LedgerEventType; parentHash: string;
  makerAgent: string; checkerAgent: string;
  authorityScope: string[]; riskLevel: RiskLevel;
  policyVersion: string; policyHash: string;
  datasetHash: string;
  modelVersion: string; confidenceScore: number;
  actor: Actor; signatures: string[];
  parentAgentDid?: string; childAgentDid?: string; spawnDepth?: number;
}

/** A receipt as the ledger holds it; the last five fields are written by the ledger. */
export interface OnChainReceipt extends Required<TrustStateTransitionInput> {
  timestamp: string; seq: number; receiptHash: string; txId: string; submitter: string;
}

export interface TaskHead { seq: number; hash: string; id: string }

export const RECEIPT_ARGS = 23;
const RISK = new Set(["LOW", "MEDIUM", "HIGH", "CRITICAL"]);
const ACTORS = new Set(["AI_AGENT", "HUMAN_PROXY"]);

/** The 23 chaincode arguments, in LENS's order. */
export function receiptArgs(r: TrustStateTransitionInput): string[] {
  return [
    r.id, r.orgId, r.taskId, r.sessionHex, r.delegationId,
    r.previousState, r.newState, r.eventType, r.parentHash,
    r.makerAgent, r.checkerAgent,
    JSON.stringify(r.authorityScope), r.riskLevel,
    r.policyVersion, r.policyHash,
    r.datasetHash,
    r.modelVersion, String(r.confidenceScore),
    r.actor, JSON.stringify(r.signatures),
    r.parentAgentDid ?? "", r.childAgentDid ?? "", String(r.spawnDepth ?? 0),
  ];
}

/** The hash the task chain links on (computed the same way by the chaincode). */
export function receiptHash(args: string[]): string {
  const h = createHash("sha256");
  for (const a of args) {
    const b = Buffer.from(a, "utf8"), n = Buffer.alloc(8);
    n.writeBigUInt64BE(BigInt(b.length));
    h.update(n).update(b);
  }
  return h.digest("hex");
}

/** What a receipt's signatures sign: its hash with no signatures. */
export const signingHash = (r: TrustStateTransitionInput) => receiptHash(receiptArgs({ ...r, signatures: [] }));

/** The receipt an argument array stands for (inverse of receiptArgs). */
export function receiptFromArgs(a: string[]): TrustStateTransitionInput {
  return {
    id: a[0]!, orgId: a[1]!, taskId: a[2]!, sessionHex: a[3]!, delegationId: a[4]!,
    previousState: a[5]!, newState: a[6]!, eventType: a[7]!, parentHash: a[8]!,
    makerAgent: a[9]!, checkerAgent: a[10]!, authorityScope: JSON.parse(a[11]!) as string[], riskLevel: a[12] as RiskLevel,
    policyVersion: a[13]!, policyHash: a[14]!, datasetHash: a[15]!, modelVersion: a[16]!, confidenceScore: Number(a[17]),
    actor: a[18] as Actor, signatures: JSON.parse(a[19]!) as string[],
    parentAgentDid: a[20]!, childAgentDid: a[21]!, spawnDepth: Number(a[22]),
  };
}

/** The rules the chaincode enforces, shared by the in-memory ledger so tests exercise the same ones. */
export function checkReceipt(a: string[], head: TaskHead | null, exists: boolean): string | null {
  if (a.length !== RECEIPT_ARGS) return `a receipt has ${a.length} arguments, not ${RECEIPT_ARGS}`;
  const [id, orgId, taskId] = a as [string, string, string];
  if (!id || id.length > 200 || !orgId || !taskId) return "id, orgId and taskId are required";
  if (!taskId.startsWith(`${orgId}/`)) return `receipt ${id}: task ${taskId} does not belong to organisation ${orgId}`;
  if (!a[7]) return `receipt ${id}: eventType is required`;
  if (!RISK.has(a[12]!)) return `receipt ${id}: riskLevel must be LOW, MEDIUM, HIGH or CRITICAL`;
  if (!ACTORS.has(a[18]!)) return `receipt ${id}: actor must be AI_AGENT or HUMAN_PROXY`;
  for (const [i, f] of [[11, "authorityScope"], [19, "signatures"]] as const) {
    try { const v = JSON.parse(a[i]!); if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw 0; }
    catch { return `${f} must be a JSON array of strings`; }
  }
  const c = Number(a[17]);
  if (a[17] === "" || !Number.isFinite(c) || c < 0 || c > 1) return `receipt ${id}: confidenceScore must be a number from 0 to 1`;
  if (!/^\d+$/.test(a[22]!)) return `receipt ${id}: spawnDepth must be a non-negative integer`;
  if (exists) return `the state transition ${id} already exists`;
  const seq = head ? head.seq + 1 : 1;
  if (a[8] !== (head?.hash ?? "")) return `receipt ${id} does not extend task ${taskId}: parentHash must be the hash of receipt ${seq - 1}`;
  return null;
}

/** Where receipts are recorded (the Fabric chaincode; an in-memory ledger in tests). */
export interface TrustLedger {
  readonly name: string;
  /** Record receipts in order, all or none, in one ledger transaction; throws when not committed. */
  recordStateTransitions(batch: string[][]): Promise<{ txId: string }>;
  queryReceipt(id: string): Promise<OnChainReceipt | null>;
  taskHistory(taskId: string): Promise<OnChainReceipt[]>;
  taskHead(taskId: string): Promise<TaskHead | null>;
}

/** In-process ledger for tests. It holds nothing across restarts, so a deployment never selects it. */
export class MemoryTrustLedger implements TrustLedger {
  readonly name = "memory";
  readonly receipts = new Map<string, OnChainReceipt>();
  readonly heads = new Map<string, TaskHead>();
  private n = 0;
  /** Fail the next `failures` submissions (tests of retry). */
  failures = 0;
  /** Commit but report a failure to the caller, as when the reply is lost. */
  loseReplies = 0;

  async recordStateTransitions(batch: string[][]) {
    if (this.failures > 0) { this.failures--; throw new Error("ledger unavailable"); }
    if (!batch.length || batch.length > 500) throw new Error("a batch holds 1 to 500 receipts");
    const heads = new Map<string, TaskHead>(), staged: OnChainReceipt[] = [], ids = new Set<string>();
    const txId = `memtx-${++this.n}`, timestamp = new Date().toISOString();
    for (const a of batch) {
      const taskId = a[2]!, head = heads.get(taskId) ?? this.heads.get(taskId) ?? null;
      const bad = checkReceipt(a, head, this.receipts.has(a[0]!) || ids.has(a[0]!));
      if (bad) throw new Error(bad);
      const hash = receiptHash(a), seq = (head?.seq ?? 0) + 1;
      const r = receiptFromArgs(a) as Required<TrustStateTransitionInput>;
      staged.push({ ...r, timestamp, seq, receiptHash: hash, txId, submitter: "MemoryMSP" });
      heads.set(taskId, { seq, hash, id: a[0]! }); ids.add(a[0]!);
    }
    for (const r of staged) this.receipts.set(r.id, r);
    for (const [t, h] of heads) this.heads.set(t, h);
    if (this.loseReplies > 0) { this.loseReplies--; throw new Error("reply lost after commit"); }
    return { txId };
  }

  async queryReceipt(id: string) { return this.receipts.get(id) ?? null; }
  async taskHistory(taskId: string) { return [...this.receipts.values()].filter((r) => r.taskId === taskId).sort((a, b) => a.seq - b.seq); }
  async taskHead(taskId: string) { return this.heads.get(taskId) ?? null; }
}
