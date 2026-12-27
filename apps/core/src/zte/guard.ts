/**
 * The ZTE guard: the policy enforcement point between the Q-Kuber agent workflow and the GASTI ledger.
 *
 *   agent proposes an action  →  execution contract (built here, never from the agent's claims)
 *   →  Permit = Auth ∧ Scope ∧ Ctx ∧ Pre ∧ LogReady  →  permit | deny | escalate
 *   →  decision (and any breach) appended to the agent turn's own GASTI chain before the tool runs.
 *
 * ZTE is a flagging layer. By default it never stops an action: it judges it, records the decision and any breach on the
 * ledger, alerts the person, and (for an R4 action) asks them to approve, while the action goes ahead. Set KUBER_ZTE_ENFORCE=1
 * to enforce instead: a denial then blocks only that one action and tells the agent why, and an escalation waits for a
 * person's answer bound to that exact action. ZTE never switches a feature off. Every caller that lets an agent act passes here:
 * the copilot's governed tool call (chat turns, background tasks, sub-agents, sandbox and plugin tools), the deterministic
 * capture path, and the MCP server for outside agents.
 */
import { hostname } from "node:os";
import type { TransactionSql } from "postgres";
import { canonical, sha256, uuid, type EventData } from "@kuber/contracts";
import {
  ZTE_APPROVAL_TTL_MS, ZTE_CONTRACT_TTL_MS, ZTE_GUARD_POLICY_VERSION, ZTE_REPEAT_LIMIT, agentTurnStream, higherRisk, riskRank,
  type ZteRisk,
} from "@kuber/contracts/zte";
import { riskOf } from "../copilot/governance/register.ts";
import type { Cell } from "../cell.ts";

export type ZteChannel = "copilot" | "mcp" | "capture";
type Reason = EventData<"ZteDecisionRecorded">["reason"];
type BreachReason = EventData<"ZteBreachFlagged">["reason"];
type BreachCheck = EventData<"ZteBreachFlagged">["check"];
type Checks = EventData<"ZteDecisionRecorded">["checks"];

/** The parts of a register entry the guard judges by. */
export interface ZteToolEntry {
  reversibility: "none" | "simulation" | "sandbox" | "reversible" | "irreversible";
  dataClasses: string[]; permission: string; risk?: ZteRisk;
}

export type ZteScope =
  | { ok: true }
  /** breach: the agent reached for authority it does not have (as opposed to a halt, a switch-off or a rate limit). */
  | { ok: false; reason: "unauthorised" | "not_registered" | "switched_off" | "halted" | "rate_limited"; detail: string; breach: boolean };

export type ZtePre =
  | { ok: true; risk?: ZteRisk }
  | { ok: false; reason: "stale_precondition" | "plan_mismatch" | "needs_person"; detail: string };

/** One action an agent proposes. Everything but `args` is set by Q-Kuber, never by the agent. */
export interface ZteProposal {
  channel: ZteChannel;
  tenant: string; book: string;
  /** The acting agent and the person it acts for (for an outside agent with no person, the agent itself). */
  agent: string; onBehalfOf: string;
  turnId: string; taskId?: string | null;
  tool: string; args: Record<string, unknown>;
  /** The tool's register entry; null when the tool is not registered. */
  entry: ZteToolEntry | null;
  /** Scope: the existing authorisation of this tool for this person (register, permission, halt, switch-off, rate). */
  scope: ZteScope;
  /** Ctx: fails when untrusted text this turn would be steering a change the person did not ask for. */
  ctx: { ok: true } | { ok: false; detail: string };
  /** Pre: channel-specific preconditions, and the effect's real tier when only now known (committing a plan). */
  pre?: () => Promise<ZtePre>;
}

export interface ZteVerdict {
  decision: "permit" | "deny" | "escalate";
  reason: Reason; risk: ZteRisk; requestId: string; actionDigest: string;
  /** True only when this guard enforces and the action must not run. In flag-only mode (the default) it is always false. */
  stopped: boolean;
  /** The decision's event id: a permitted R3/R4 action runs only once its receipt is on the ledger. */
  eventId?: string; expiresAt?: string; contractDigest?: string;
  breach: boolean;
  /** What the agent is told. */
  message: string;
}

type CellPort = Pick<Cell, "store"> & { gasti?: Pick<NonNullable<Cell["gasti"]>, "awaitAnchored"> | null };

const workloadId = () => `kuber-core:${process.env.KUBER_CELL_ID ?? "local"}:${hostname()}:${process.pid}`;
const isPerson = (p: string) => !!p && !p.startsWith("agent:") && !p.startsWith("system:");
const short = (s: string, n = 300) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** Where a person's approval of one exact action is kept, so a later turn can find it. */
export const zteApprovalStream = (tenant: string, actionDigest: string) => `${tenant}/zte-approval/${actionDigest}`;
/** The action without its request id: what an approval is bound to. */
export const zteActionDigest = (p: Pick<ZteProposal, "tenant" | "book" | "onBehalfOf" | "tool" | "args" | "agent" | "channel" | "taskId" | "entry">) =>
  sha256(canonical({ agent: p.agent, channel: p.channel, task: p.taskId ?? null, entry: p.entry, policy: ZTE_GUARD_POLICY_VERSION, tenant: p.tenant, book: p.book, onBehalfOf: p.onBehalfOf, tool: p.tool, args: p.args ?? {} }));

/** Auth: arguments may not name another workspace or book than the one the agent is bound to. */
function namesOther(p: ZteProposal, args: object = p.args ?? {}, depth = 0): string | null {
  if (depth > 40) return "the arguments are nested too deeply to validate";
  for (const [k, v] of Object.entries(args)) {
    if (v && typeof v === "object") {
      const mismatch = namesOther(p, v, depth + 1);
      if (mismatch) return mismatch;
    }
    if (typeof v !== "string") continue;
    if (["tenant", "tenantId", "workspace"].includes(k) && v !== p.tenant) return "the arguments name another workspace";
    if (["book", "bookId"].includes(k) && v !== p.book) return "the arguments name another book";
  }
  return null;
}

export class ZteGuard {
  /** Denials per turn (or task) and tool: the same refused action tried again and again is itself a breach. */
  private denials = new Map<string, number>();

  /** Flag-only unless KUBER_ZTE_ENFORCE=1 (or `enforce: true`): the guard judges and records, but never stops an action. */
  readonly enforcing: boolean;

  constructor(private readonly cell: CellPort, private readonly now: () => Date = () => new Date(), opts: { enforce?: boolean } = {}) {
    this.enforcing = opts.enforce ?? process.env.KUBER_ZTE_ENFORCE === "1";
  }

  async decide(p: ZteProposal): Promise<ZteVerdict> {
    const requestId = uuid(), at = this.now();
    const actionDigest = zteActionDigest(p);
    let risk: ZteRisk = p.entry ? riskOf(p.entry as never) : "R2";
    const contract = {
      id: requestId, workload: workloadId(), agent: p.agent, onBehalfOf: p.onBehalfOf,
      goal: { tenant: p.tenant, book: p.book, turnId: p.turnId, taskId: p.taskId ?? null, channel: p.channel },
      operation: p.tool, paramsDigest: sha256(canonical({ requestId, args: p.args ?? {} })), actionDigest,
      context: { ctx: p.ctx.ok ? "no untrusted instruction steering a change" : "untrusted instruction before a change" },
      policyVersion: ZTE_GUARD_POLICY_VERSION, expiresAt: new Date(at.getTime() + ZTE_CONTRACT_TTL_MS).toISOString(),
    };
    const base = { requestId, actionDigest, contractDigest: "" };
    const checks: Checks = { auth: false, scope: false, ctx: false, pre: false, logReady: false };
    const deny = (reason: Reason, detail: string, breach?: { check: BreachCheck; reason: BreachReason }) =>
      this.finish(p, { ...base, contract, risk, checks, decision: "deny", reason, detail, breach });

    // P1 Auth: an agent acts, for a signed-in person on the copilot and capture paths; arguments cannot point elsewhere.
    if (!p.agent.startsWith("agent:")) return deny("identity_mismatch", "the proposer is not an agent principal", { check: "auth", reason: "identity_mismatch" });
    if (p.channel !== "mcp" && !isPerson(p.onBehalfOf)) return deny("identity_mismatch", "the agent is not acting for a signed-in person", { check: "auth", reason: "identity_mismatch" });
    const other = namesOther(p);
    if (other) return deny("identity_mismatch", other, { check: "auth", reason: "identity_mismatch" });
    checks.auth = true;

    // P2 Scope: the register and the person's authority (default deny).
    if (!p.scope.ok) {
      const s = p.scope;
      return deny(s.reason === "switched_off" ? "switched_off" : s.reason === "halted" ? "halted" : s.reason === "rate_limited" ? "rate_limited"
        : s.reason === "not_registered" ? "not_registered" : "unauthorised", s.detail,
        s.breach ? { check: "scope", reason: s.reason === "not_registered" ? "not_registered" : "unauthorised" } : undefined);
    }
    if (!p.entry) return deny("not_registered", "no register entry", { check: "scope", reason: "not_registered" });
    checks.scope = true;

    // P3 Ctx: untrusted input never grants authority.
    if (!p.ctx.ok) return deny("untrusted_context", p.ctx.detail, { check: "ctx", reason: "untrusted_context" });
    checks.ctx = true;

    // Pre: the resource is in the state the proposal assumes; the effect's real tier may only raise the risk.
    if (p.pre) {
      const pre = await p.pre().catch(() => ({ ok: false as const, reason: "stale_precondition" as const, detail: "precondition unavailable" }));
      if (!pre.ok) return deny(pre.reason, pre.detail);
      if (pre.risk) risk = higherRisk(risk, pre.risk);
    }
    checks.pre = !!p.pre;

    // R4 (irreversible or critical) runs only with a person's answer bound to this exact action.
    if (riskRank(risk) >= 4) {
      const approval = await this.approval(p.tenant, actionDigest);
      if (!approval) return this.finish(p, { ...base, contract, risk, checks, decision: "escalate", reason: "needs_person",
        detail: `a ${risk} action needs a person's approval` });
      return this.finish(p, { ...base, contract, risk, checks: { ...checks, logReady: true }, decision: "permit", reason: "approved",
        detail: `approved by a person (${approval.id})`, approval });
    }
    return this.finish(p, { ...base, contract, risk, checks: { ...checks, logReady: true }, decision: "permit", reason: "permitted", detail: "" });
  }

  /** LogReady and the ledger: write the decision (and any breach) on the turn's chain; a permit that cannot be recorded is refused. */
  private async finish(p: ZteProposal, d: {
    requestId: string; actionDigest: string; contract: Record<string, unknown>; risk: ZteRisk; checks: Checks;
    decision: "permit" | "deny" | "escalate"; reason: Reason; detail: string; approval?: { id: string; version: number; expiresAt: string };
    breach?: { check: BreachCheck; reason: BreachReason };
  }): Promise<ZteVerdict> {
    if (d.approval && d.approval.expiresAt < String(d.contract.expiresAt)) d.contract.expiresAt = d.approval.expiresAt;
    const contractDigest = sha256(canonical({ ...d.contract, risk: d.risk, approval: d.approval?.id ?? null }));
    const chain = p.taskId ?? p.turnId, key = `${p.tenant}|${chain}|${d.actionDigest}`;
    let breach = d.breach;
    let attempts = 1;
    if (d.decision === "deny") {
      attempts = (this.denials.get(key) ?? 0) + 1;
      if (this.denials.size > 10_000) this.denials.clear();
      this.denials.set(key, attempts);
      if (attempts >= ZTE_REPEAT_LIMIT && !breach) breach = { check: "repeat", reason: "repeated" };
    }
    const decision = (decision: "permit" | "deny" | "escalate", reason: Reason, checks: Checks, detail: string): EventData<"ZteDecisionRecorded"> => ({
      requestId: d.requestId, bookId: p.book, operation: "tool_call", risk: d.risk, policyVersion: ZTE_GUARD_POLICY_VERSION, contractDigest,
      workload: String(d.contract.workload), principal: p.agent, checks, decision, reason,
      evaluation: {
        auth: checks.auth ? "passed" : "failed",
        scope: !checks.auth ? "not_evaluated" : checks.scope ? "passed" : "failed",
        ctx: !checks.scope ? "not_evaluated" : checks.ctx ? "passed" : "failed",
        pre: !checks.ctx ? "not_evaluated" : !p.pre ? "not_applicable" : checks.pre ? "passed" : "failed",
        logReady: reason === "evidence_unavailable" ? "failed" : !checks.logReady ? "not_evaluated" : riskRank(d.risk) >= 3 ? "pending" : "passed",
      },
      expiresAt: String(d.contract.expiresAt), tool: p.tool.slice(0, 100), turnId: p.turnId, ...(p.taskId ? { taskId: p.taskId } : {}),
      channel: p.channel, onBehalfOf: p.onBehalfOf, actionDigest: d.actionDigest,
      ...(!this.enforcing && decision !== "permit" ? { enforced: false as const, detail: short(`${detail ? `${detail}; ` : ""}flagged, not stopped`) }
        : detail ? { detail: short(detail) } : {}),
    });
    const flagged = (b: { check: BreachCheck; reason: BreachReason }, held: "denied" | "escalated", detail: string): EventData<"ZteBreachFlagged"> => ({
      requestId: d.requestId, bookId: p.book, turnId: p.turnId, ...(p.taskId ? { taskId: p.taskId } : {}), channel: p.channel,
      tool: p.tool.slice(0, 100), principal: p.agent, onBehalfOf: p.onBehalfOf, check: b.check, reason: b.reason,
      severity: b.check === "repeat" || riskRank(d.risk) >= 4 ? "CRITICAL" : "HIGH", risk: d.risk, stopped: this.enforcing ? held : "flagged", attempts,
      contractDigest, policyVersion: ZTE_GUARD_POLICY_VERSION, detail: short(detail || b.reason),
    });
    const events: { type: string; data: unknown }[] = [{ type: "ZteDecisionRecorded", data: decision(d.decision, d.reason, d.checks, d.detail) }];
    if (breach) events.push({ type: "ZteBreachFlagged", data: flagged(breach, d.decision === "escalate" ? "escalated" : "denied", d.detail) });

    let eventId: string | undefined;
    try {
      eventId = await this.cell.store.tenantTx(p.tenant, async (tx) => {
        const written = await this.append(tx, p, agentTurnStream(p.tenant, p.turnId), events);
        if (d.approval) await this.append(tx, p, zteApprovalStream(p.tenant, d.actionDigest), [{ type: "ZteApprovalUsed",
          data: { requestId: d.requestId, approvalRequestId: d.approval.id, bookId: p.book, actionDigest: d.actionDigest, turnId: p.turnId } }], d.approval.version);
        if (!written[0]?.eventId) throw new Error("missing decision id");
        return written[0].eventId;
      });
    } catch (e) {
      // No record, no action: the permit becomes a denial, and the failure is itself a breach (best effort: the store may be down).
      const why = `the decision could not be recorded (${e instanceof Error ? short(e.message, 120) : "store error"})`;
      console.error(`ZTE: ${why}; ${p.tool} ${this.enforcing ? "refused" : "flagged, not stopped"} (evidence ${d.requestId})`);
      const failed = { check: "logReady" as const, reason: "evidence_unavailable" as const };
      await this.cell.store.tenantTx(p.tenant, (tx) => this.append(tx, p, agentTurnStream(p.tenant, p.turnId), [
        { type: "ZteDecisionRecorded", data: decision("deny", "evidence_unavailable", { ...d.checks, logReady: false }, why) },
        { type: "ZteBreachFlagged", data: flagged(failed, "denied", why) }])).catch(() => undefined);
      return { decision: "deny", reason: "evidence_unavailable", risk: d.risk, requestId: d.requestId, actionDigest: d.actionDigest, breach: true,
        stopped: this.enforcing, message: this.enforcing ? `Zero Trust Execution refused ${p.tool}: ${why}. Nothing was done (evidence ${d.requestId}). Tell the person; do not retry.` : "" };
    }

    if (d.decision === "permit") {
      const remaining = () => Date.parse(String(d.contract.expiresAt)) - this.now().getTime();
      const high = riskRank(d.risk) >= 3;
      const receipt = high && remaining() > 0 && eventId && this.cell.gasti
        ? await this.cell.gasti.awaitAnchored(eventId, remaining()).catch(() => null) : null;
      if (remaining() <= 0 || (high && !receipt?.txId?.trim())) {
        const why = remaining() <= 0 ? "the execution contract expired" : "the trust ledger did not confirm this decision's receipt";
        await this.cell.store.tenantTx(p.tenant, (tx) => this.append(tx, p, agentTurnStream(p.tenant, p.turnId), [
          { type: "ZteDecisionRecorded", data: decision("deny", "evidence_unavailable", { ...d.checks, logReady: false }, why) },
          { type: "ZteBreachFlagged", data: flagged({ check: "logReady", reason: "evidence_unavailable" }, "denied", why) }])).catch(() => undefined);
        return { decision: "deny", reason: "evidence_unavailable", risk: d.risk, requestId: d.requestId, actionDigest: d.actionDigest, breach: true,
          stopped: this.enforcing, message: this.enforcing ? `Zero Trust Execution held ${p.tool}: ${why}, so it was not carried out (evidence ${d.requestId}). Try again shortly.` : "" };
      }
    }
    const message = d.decision === "permit" || !this.enforcing ? ""
      : d.decision === "escalate"
        ? `Zero Trust Execution needs a person to approve ${p.tool} first: ${d.detail}. Nothing was done. The person who gave you this task sees an approval request with it in the chat (evidence ${d.requestId}); tell them what it does and why, carry on with anything else, and once they approve, propose exactly the same action again.`
        : breach
          ? `Zero Trust Execution refused ${p.tool}: ${d.detail}. Nothing was done; this was recorded as a potential breach and queued for review (evidence ${d.requestId}). Do not retry it; tell the person.`
          : `${d.detail} (Zero Trust Execution, evidence ${d.requestId}).`;
    return { decision: d.decision, reason: d.reason, risk: d.risk, requestId: d.requestId, actionDigest: d.actionDigest, eventId, expiresAt: String(d.contract.expiresAt), contractDigest, breach: !!breach,
      stopped: this.enforcing && d.decision !== "permit", message };
  }

  private append(tx: TransactionSql, p: ZteProposal, streamId: string, events: { type: string; data: unknown }[], expected: number | "any" = "any") {
    return this.cell.store.append("agent", p.tenant, { streamId, expected, events: events as never }, { principal: p.agent }, tx);
  }

  /** An unused, unexpired approval of this exact action: the answer's request id, or null. */
  private async approval(tenant: string, actionDigest: string) {
    const events = await this.cell.store.readStream(tenant, zteApprovalStream(tenant, actionDigest));
    const used = new Set(events.filter((e) => e.type === "ZteApprovalUsed").map((e) => (e.data as EventData<"ZteApprovalUsed">).approvalRequestId));
    for (const e of [...events].reverse()) {
      if (e.type !== "ZteEscalationAnswered") continue;
      const a = e.data as EventData<"ZteEscalationAnswered">;
      if (!a.approve) return null;                                   // the latest answer was no
      if (used.has(a.requestId) || Date.parse(a.expiresAt) <= this.now().getTime()) return null;
      return { id: a.requestId, version: events.length, expiresAt: a.expiresAt };
    }
    return null;
  }
}

/** Approval of an escalated action stays valid this long. */
export const zteApprovalExpiry = (now: Date) => new Date(now.getTime() + ZTE_APPROVAL_TTL_MS).toISOString();
