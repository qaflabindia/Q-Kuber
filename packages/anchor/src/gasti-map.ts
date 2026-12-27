/**
 * Q-Kuber events as GASTI receipts (LENS's field meanings).
 *
 *   id             the event id (one receipt per event; retries are idempotent)
 *   orgId          the workspace
 *   taskId         the chain the receipt extends: the event's stream; an agent turn (its tool invocations, then
 *                  its seal) is one task; a spawn is recorded on the parent task
 *   sessionHex     the agent session hash (agent turns)
 *   delegationId   the interaction mode, and for agent work the person it acted for: MANUAL,
 *                  SUPERVISED:<person>, AUTONOMOUS:<person>
 *   previous/new   the task's previous state and the state this event moves it to
 *   eventType      LENS's family (MAKER_SUBMISSION, CHECKER_APPROVAL, TOOL_INVOCATION, SESSION_SEALED,
 *                  AGENT_SPAWNED, ...) or the Q-Kuber event type
 *   maker/checker  the actor (an agent's DID, a person's principal) and, for decisions, who checked
 *   authority      the tools, or the operation, the action used
 *   policy*        the prompt, policy or plan the action ran under
 *   datasetHash    the event's salted digest (it ties the receipt to the event store's hash chain); for a
 *                  tool invocation, the hash of the tool input (as LENS)
 *   model*         the model engine and the grounding outcome (agent turns)
 *   spawn*         the parent and child agent DIDs and the depth (agent-agent)
 */
import type { Actor, InteractionMode, RiskLevel, TrustStateTransitionInput } from "./gasti.ts";

/** An event row as stored (data opened when the tenant's key is available). */
export interface GastiEvent {
  event_id: string; global_position: string; tenant_id: string; stream_id: string; stream_version: number;
  type: string; schema_version: number; meta: { principal: string; correlationId?: string; commandId?: string };
  digest: string | null; recorded_at: Date;
}

export interface MapContext {
  /** The DID of an agent principal or a task's agent session (`task:<id>`). */
  did(subject: string): Promise<string>;
  /** The task's latest receipt, if any. */
  prev: { hash: string; newState: string } | null;
}

type Data = Record<string, unknown> | null;
const str = (v: unknown) => (typeof v === "string" ? v : "");
const isAgent = (p: string) => p.startsWith("agent:");

/** The chain an event's receipt extends. */
export function taskOf(ev: GastiEvent, data: Data): string {
  const t = ev.tenant_id;
  if ((ev.type === "AgentToolInvoked" || ev.type === "AgentTurnRecorded") && str(data?.turnId)) return `${t}/agent-turn/${str(data!.turnId)}`;
  // ZTE (the guard): its decisions, breaches and a person's answers sit on the agent turn's own chain, next to the tool receipts.
  if (ZTE_ON_TURN.has(ev.type) && str(data?.turnId)) return `${t}/agent-turn/${str(data!.turnId)}`;
  if (ev.type === "AgentSubtaskSpawned" && str(data?.parentTaskId)) return `${t}/orchestrator/${str(data!.parentTaskId)}`;
  return ev.stream_id.startsWith(`${t}/`) ? ev.stream_id : `${t}/${ev.stream_id}`;
}

const TOOL_RISK: Record<string, RiskLevel> = { none: "LOW", simulation: "LOW", sandbox: "LOW", reversible: "MEDIUM", irreversible: "HIGH" };
/** ZTE assurance tiers on the LENS risk scale. */
const ZTE_RISK: Record<string, RiskLevel> = { R0: "LOW", R1: "MEDIUM", R2: "MEDIUM", R3: "HIGH", R4: "CRITICAL" };
const ORCHESTRATED =new Set(["OrchestratorTaskChanged", "AgentSubtaskSpawned"]);
const ZTE_ON_TURN = new Set(["ZteOutcomeRecorded", "ZteDecisionRecorded", "ZteBreachFlagged", "ZteEscalationAnswered", "ZteApprovalUsed"]);

/** The mode and the person an agent acted for. */
function modeOf(ev: GastiEvent, data: Data, principal: string): { mode: InteractionMode; person: string } {
  if (ev.type === "AgentToolInvoked") return { mode: data?.mode === "autonomous" ? "AUTONOMOUS" : "SUPERVISED", person: str(data?.onBehalfOf) };
  if (ZTE_ON_TURN.has(ev.type) && str(data?.onBehalfOf))
    return { mode: str(data?.taskId) ? "AUTONOMOUS" : "SUPERVISED", person: str(data?.onBehalfOf) };
  if (ORCHESTRATED.has(ev.type)) return { mode: "AUTONOMOUS", person: str(data?.by) || principal };
  if (ev.type === "AgentTurnRecorded") return { mode: str(data?.taskId) ? "AUTONOMOUS" : "SUPERVISED", person: str(data?.onBehalfOf) };
  if (ev.type === "AgentTaskMessagePosted") return { mode: "AUTONOMOUS", person: data?.kind === "person" ? principal : str(data?.owner) };
  if (isAgent(principal)) return { mode: "SUPERVISED", person: str(data?.onBehalfOf) || str(data?.requestedBy) };
  // A person deciding on something an agent prepared is supervision of the agent.
  const preparedBy = str(data?.preparedBy);
  if (preparedBy && isAgent(preparedBy)) return { mode: "SUPERVISED", person: principal };
  return { mode: "MANUAL", person: "" };
}

/** Who acted, as LENS records it: an agent's DID, or a person's principal. */
async function party(p: string, ctx: MapContext): Promise<string> {
  return p && isAgent(p) ? ctx.did(p) : p;
}

/** The receipt for one event (no parentHash and no signatures yet: the recorder adds them). */
export async function mapEvent(ev: GastiEvent, data: Data, ctx: MapContext): Promise<Omit<TrustStateTransitionInput, "parentHash" | "signatures">> {
  const principal = ev.meta.principal;
  const { mode, person } = modeOf(ev, data, principal);
  const actor: Actor = isAgent(principal) || mode === "AUTONOMOUS" && ev.type !== "AgentTaskMessagePosted" ? "AI_AGENT" : "HUMAN_PROXY";
  const r: Omit<TrustStateTransitionInput, "parentHash" | "signatures"> = {
    id: ev.event_id, orgId: ev.tenant_id, taskId: taskOf(ev, data), sessionHex: "",
    delegationId: mode === "MANUAL" || !person ? mode : `${mode}:${person}`,
    previousState: ctx.prev?.newState ?? "", newState: str(data?.status) || ev.type, eventType: ev.type,
    makerAgent: await party(principal, ctx), checkerAgent: "",
    authorityScope: [ev.type], riskLevel: "MEDIUM", policyVersion: "", policyHash: "",
    datasetHash: ev.digest ?? "", modelVersion: "", confidenceScore: 1, actor,
    parentAgentDid: "", childAgentDid: "", spawnDepth: 0,
  };
  if (!data) return r;   // crypto-shredded workspace: only what the envelope says
  const d = data;
  switch (ev.type) {
    case "AgentToolInvoked": {
      const tool = str(d.tool), task = str(d.taskId);
      Object.assign(r, { eventType: "TOOL_INVOCATION", previousState: ctx.prev?.newState ?? "TOOL_PENDING", newState: "TOOL_DISPATCHED",
        authorityScope: [tool], riskLevel: tool.startsWith("kuber_instance") ? "CRITICAL" : ZTE_RISK[str(d.risk)] ?? TOOL_RISK[str(d.reversibility)] ?? "MEDIUM",
        policyVersion: str(d.policyVersion) || str(d.reversibility), policyHash: ev.digest ?? "", datasetHash: str(d.inputHash) });
      if (task) r.makerAgent = await ctx.did(`task:${task}`);
      break;
    }
    case "AgentTurnRecorded": {
      const tools = (d.tools as { tool: string; reversibility: string }[] | undefined) ?? [];
      const prompt = d.prompt as { version?: string; hash?: string } | undefined, grounding = d.grounding as { ok?: boolean } | undefined;
      const flagged = d.hitlBypass === true || ((d.anomalies as unknown[] | undefined)?.length ?? 0) > 0;
      Object.assign(r, { eventType: "SESSION_SEALED", newState: `SESSION_SEALED:${str(d.outcome)}`, sessionHex: str(d.sessionHash),
        authorityScope: [...new Set(tools.map((t) => t.tool))], modelVersion: str(d.engine),
        policyVersion: str(prompt?.version), policyHash: str(prompt?.hash), confidenceScore: grounding?.ok === false ? 0 : 1,
        riskLevel: flagged ? "CRITICAL" : tools.some((t) => t.reversibility === "irreversible") ? "HIGH" : "MEDIUM" });
      if (str(d.taskId)) r.makerAgent = await ctx.did(`task:${str(d.taskId)}`);
      break;
    }
    case "AgentSubtaskSpawned":
      // The subtask's title is the person's wording: not written to the ledger (which nothing can erase), only its input's hash.
      Object.assign(r, { eventType: "AGENT_SPAWNED", newState: "SUBTASK_SPAWNED", authorityScope: ["orchestrator.subtask"],
        makerAgent: await ctx.did(`task:${str(d.parentTaskId)}`), parentAgentDid: await ctx.did(`task:${str(d.parentTaskId)}`),
        childAgentDid: await ctx.did(`task:${str(d.taskId)}`), spawnDepth: Number(d.depth ?? 1), policyHash: str(d.inputHash) });
      break;
    case "OrchestratorTaskChanged":
      Object.assign(r, { newState: str(d.status), eventType: d.status === "running" ? "MAKER_CLAIM" : d.status === "completed" ? "MAKER_SUBMISSION" : ev.type,
        makerAgent: await ctx.did(`task:${str(d.taskId)}`), checkerAgent: principal });
      break;
    case "AgentTaskMessagePosted":
      Object.assign(r, { newState: `MESSAGE:${str(d.kind)}`, actor: d.kind === "agent" ? "AI_AGENT" : "HUMAN_PROXY", makerAgent: d.kind === "agent" ? await ctx.did(`task:${str(d.taskId)}`) : await party(str(d.by) || principal, ctx) });
      break;
    case "PlanProposed":
      Object.assign(r, { eventType: "MAKER_SUBMISSION", newState: "proposed", makerAgent: await party(str(d.preparedBy), ctx), authorityScope: [str(d.op)],
        policyVersion: str(d.gate), policyHash: str(d.hash), riskLevel: d.needsPerson ? "HIGH" : "MEDIUM" });
      break;
    case "PlanApproved": {
      const policy = d.policy as { level?: string } | null | undefined;
      Object.assign(r, { eventType: "CHECKER_APPROVAL", newState: "approved", makerAgent: await party(str(d.preparedBy), ctx),
        checkerAgent: await party(str(d.checker) || str(d.approvedBy) || principal, ctx), authorityScope: [str(d.op)],
        policyVersion: policy?.level ?? str(d.gate), policyHash: str(d.hash), riskLevel: d.needsPerson ? "HIGH" : "MEDIUM" });
      break;
    }
    case "PlanApprovalRecorded":
      Object.assign(r, { eventType: "CHECKER_APPROVAL", newState: "approval_recorded", makerAgent: await party(str(d.preparedBy), ctx),
        checkerAgent: await party(principal, ctx), policyHash: str(d.hash), riskLevel: "HIGH" });
      break;
    case "PlanDiscarded":
      Object.assign(r, { eventType: "CHECKER_REJECTION", newState: "discarded", checkerAgent: await party(principal, ctx), authorityScope: [str(d.op)] });
      break;
    case "SelfApprovalRecorded":
      Object.assign(r, { eventType: "CHECKER_APPROVAL", newState: "self_approved", checkerAgent: await party(principal, ctx), authorityScope: [str(d.op)], riskLevel: "HIGH" });
      break;
    case "InstanceActionProposed":
      Object.assign(r, { eventType: "MAKER_SUBMISSION", newState: "proposed", authorityScope: [`${str(d.operation)}:${str(d.service)}`], riskLevel: "CRITICAL" });
      break;
    case "InstanceActionDecided":
      Object.assign(r, { eventType: d.approve ? "CHECKER_APPROVAL" : "CHECKER_REJECTION", newState: d.approve ? "approved" : "rejected",
        checkerAgent: await party(str(d.decidedBy) || principal, ctx), policyHash: str(d.planHash), riskLevel: "CRITICAL" });
      break;
    // ZTE: the decision on one execution contract, then the independent verifier's outcome, on the request's own chain.
    case "ZteDecisionRecorded":
      Object.assign(r, { eventType: d.decision === "permit" ? "CHECKER_APPROVAL" : d.decision === "escalate" ? "CHECKER_ESCALATION" : "CHECKER_REJECTION",
        previousState: ctx.prev?.newState ?? "ZTE_PROPOSED",
        newState: d.decision === "permit" ? ((d.evaluation as { logReady?: string })?.logReady === "pending" ? "ZTE_AWAITING_LEDGER" : "ZTE_AUTHORISED") : d.decision === "escalate" ? `ZTE_ESCALATED:${str(d.reason)}` : `ZTE_DENIED:${str(d.reason)}`,
        checkerAgent: "zte-policy", authorityScope: [str(d.tool) ? `zte:tool_call:${str(d.tool)}` : `zte:${str(d.operation)}`], riskLevel: ZTE_RISK[str(d.risk)] ?? "HIGH",
        policyVersion: str(d.policyVersion), policyHash: str(d.contractDigest) });
      break;
    // ZTE: a potential breach the guard found and stopped: HIGH, or CRITICAL for an R4 action or repeated attempts.
    case "ZteBreachFlagged":
      Object.assign(r, { eventType: "ZTE_BREACH", previousState: ctx.prev?.newState ?? "ZTE_PROPOSED",
        newState: `ZTE_BREACH:${str(d.check)}:${str(d.reason)}`, checkerAgent: "zte-policy", authorityScope: [`zte:tool_call:${str(d.tool)}`],
        riskLevel: d.severity === "CRITICAL" ? "CRITICAL" : "HIGH", policyVersion: str(d.policyVersion), policyHash: str(d.contractDigest), confidenceScore: 0 });
      break;
    // ZTE: a person's answer to an escalated action, bound to that exact action (policyHash = its action digest).
    case "ZteEscalationAnswered":
      Object.assign(r, { eventType: d.approve ? "CHECKER_APPROVAL" : "CHECKER_REJECTION", previousState: ctx.prev?.newState ?? "ZTE_ESCALATED",
        newState: d.approve ? "ZTE_APPROVED" : "ZTE_DECLINED", checkerAgent: await party(str(d.by) || principal, ctx),
        authorityScope: [`zte:tool_call:${str(d.tool)}`], riskLevel: "HIGH", policyHash: str(d.actionDigest) });
      break;
    case "ZteApprovalUsed":
      Object.assign(r, { eventType: "STEP_SIPOC_LOGGED", previousState: ctx.prev?.newState ?? "ZTE_APPROVED", newState: "ZTE_APPROVAL_USED",
        checkerAgent: "zte-policy", riskLevel: "HIGH", policyHash: str(d.actionDigest) });
      break;
    // datasetHash stays the event's digest, which covers the result digest in the event: the watchdog checks the event against it.
    case "ZteOutcomeRecorded": {
      const verifier = d.verifier as { id?: string; version?: string } | undefined;
      Object.assign(r, { eventType: "STEP_SIPOC_LOGGED", previousState: ctx.prev?.newState ?? "ZTE_AUTHORISED", newState: `ZTE_${str(d.state).toUpperCase()}`,
        policyVersion: str(d.policyVersion), checkerAgent: `${str(verifier?.id)}@${str(verifier?.version)}`, policyHash: str(d.contractDigest),
        confidenceScore: d.state === "accepted" ? 1 : 0, riskLevel: d.state === "rejected" ? "CRITICAL" : "MEDIUM" });
      break;
    }
    case "DelegationGranted":
      Object.assign(r, { eventType: "AUTHORITY_DELEGATION", newState: "delegated", makerAgent: await party(str(d.grantor) || principal, ctx),
        checkerAgent: await party(str(d.grantee), ctx), authorityScope: [str(d.action)], riskLevel: "HIGH" });
      break;
  }
  return r;
}
