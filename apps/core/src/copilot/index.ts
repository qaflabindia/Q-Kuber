import {resolveAgentMode,type AgentMode} from '../capabilities/agent-mode.ts';
import {masterCreationRequest} from '../capabilities/intent.ts';
import {administrationReasoner,administrationTools} from '../capabilities/administration.ts';
import {codingTools} from '../capabilities/sandbox.ts';
import {authorizeDevelopment,isSystemOwner} from '../capabilities/instance.ts';
import {capabilityReply} from '../capabilities/development.ts';
/**
 * The copilot: answers from the books and turns a person's instruction into operation plans shown
 * as cards. AAWDS specification (design section 2):
 *
 *   E   trigger sync (one chat request per turn); adaptation: session memory only. History comes
 *       from the client, capped here at the last 8 messages (user and assistant only, oldest first);
 *       the server keeps no conversation. History is context for the model, never grounds: figures
 *       in it are not evidence (GEN-01 grounds only on this turn's tool outputs), a plan it names is
 *       simulated again, and a standing rule stated in chat becomes a governed proposal instead of
 *       being remembered (context integrity).
 *   L1  tools only (agent-tools.ts read tools, the ops catalogue as plan tools); no code execution.
 *       kuber_commit is never offered: writes are plans a person approves on the canvas.
 *   L3  mixed: the deterministic router (router.ts) is the static fast path; only when it cannot
 *       resolve does a bounded model loop run (at most 8 steps, a per-turn timeout, tools allowed
 *       only if the governance register admits them).
 *   L2  reactive (ReAct) inside that loop, through the Reasoner interface (never a model directly).
 *   L4  n = 1.
 *   L5  the Governance interface at every boundary: halted (AGT-09, first), admitTurn (TOL-07),
 *       screenInput (PRM-04/06), authorizeTool (TOL-01/04, AGT-01/03) before every tool call,
 *       screenToolOutput (PRM-08) before the model sees an output, checkGrounding (GEN-01) on the
 *       reply, record (TOL-05, AGT-07) for every turn on both paths, prompt (PRM-01..03).
 *
 * The copilot never acts as the person: it prepares plans as agent:copilot on their behalf, within
 * their role and book scope, and the person (or another approver) commits them.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Plan } from "@kuber/ops";
import { accountingPeriod, fiscalCalendarOf, isIsoDate, type AccountingPeriod, type FiscalSpec } from "@kuber/contracts";
import { COPILOT } from "@kuber/identity";
import { zteEnabled, type ZteRisk } from "@kuber/contracts/zte";
import { ZteGuard, type ZteScope, type ZteToolEntry } from "../zte/guard.ts";
import type { Cell } from "../cell.ts";
import { readGuard } from "../agent-tools.ts";
import { kuberTools, type ToolResult, type ToolSpec, type Who } from "../tools.ts";
import type { ExternalTools } from "./external.ts";
import type { LlmProvider } from "./provider.ts";
import { financePreview } from "@kuber/agent";
import { suppliedExample, HELP, ROUTER_VERSION, helpText, route, periodIn, dateIn, type AccountRef, type Routed, type StandingRule } from "./router.ts";
import { DEFAULT_STALL_ROUNDS, REPEAT_FAILURES, SIGNATURES_MAX, evidenceKey, failureSignature, failuresOf, progressOf, repeatedFailureNote, rulesKey, strategyReview, type CheckMemo, type TaskProgress } from "./persistence.ts";
import { TRANSIENT_TRIES, resilientReasoner, transientModelFailure, type RetryNotice } from "./resilient.ts";
import { meteredReasoner, turnLog, type TurnLog } from "./turn-log.ts";
import { Usage, budgetAnswer, taskTokenBudget } from "../agent/usage.ts";
import { TurnBudget, govFlag, noNewEvidence, NO_NEW_EVIDENCE_NOTE, stepLabel, tripText, type BudgetDimension } from "../agent/governance.ts";
import { isReasoner, llmReasoner, type ComposeRequest, type ModelUsage, type NextStepRequest, type Reasoner, type ReasonerPrompt, type ReasonerStep } from "./reasoner-types.ts";
import type { ContextManifest, GroundingResult, InputVerdict, Reversibility, ToolCallRecord, TurnRecord } from "./governance/contracts.ts";
import { createStubGovernance, deniedFlag, type CoreGovernance } from "./governance/stub.ts";
import { checkCompleteness, extractFigures, toolValues } from "./governance/grounding.ts";
import { buildMandate, mandateAdmits, type Mandate } from "../agent/mandate.ts";
import { Collaboration } from "../agent/collab.ts";
import { CHECKER_STEPS, actgFlag, developmentChecks, developmentGate, scriptChecks, financeFindings, checkerBrief, noProgress, parseVerdict, ruleChecks, ruleOutcomes, outcome, retryable, type CheckOutcome, type CheckResult } from "../agent/checker.ts";
import { Schedules } from "../agent/schedules.ts";
import { skills as SKILLS, skillById, skillInstructions } from "../skills/catalogue.ts";
import { TaskThread, type IncomingMessage } from "../agent/task-thread.ts";
import { chooseTier, tierPolicy, type TierPolicy } from "../agent/model-tiers.ts";
import { Capabilities, installableSkills } from "../agent/capabilities.ts";
import type { ExperienceSink, TraceDecision } from "../agent/evolution.ts";
import { outputNote, requestedOutput, type OutputFormat } from "./output-format.ts";
import { WorkspaceSkills, isWorkspaceSkill } from "../agent/workspace-skills.ts";
import { skillRuntimeTools, type ApiReader } from "../agent/skill-runtime.ts";
import { draftTools, type ApiWriter } from "../agent/draft-actions.ts";
import { recallTool, rememberTask, workMemoryContext, type WorkMemoryPort } from "../agent/work-memory.ts";
import { personalTool } from "../community.ts";
import { BUDGETS, CODING_CONTEXT, COMPACTED, FINANCE_CONTEXT, CORE_ADMIN_TOOLS, CORE_FINANCE_TOOLS, RUNTIME_TOOLS, checkpointSteps, cutOutput, collaborationTools, compactSteps, type ContextProfile, phase3Tools, runtimeTools, searchTools, spawnTool,
  type Subtask,
  type BudgetClass, type Checkpoint, type Question, type Resume, type TaskPlan } from "../agent/runtime-tools.ts";

export interface CopilotReply {
  reply: string; cards: Plan[]; suggestions?: string[]; engine: string; trace: { tool: string; ok: boolean }[];
  /** AGT-26: what the model saw at each step (counts and hashes). */
  manifest?: ContextManifest;
  /** Tools whose output the answer is built from ("Answered from: …"). */
  answeredFrom: string[];
  outcome: TurnRecord["outcome"];
  turnId: string;
  completion?:"complete"|"blocked";
  effectUncertain?: boolean;
  accountingContext?: Pick<AccountingPeriod,"from"|"to"|"postingDate">;
  accountingContextChanged?:boolean;
  configurations?: {title:string;hash:string;body:Record<string,unknown>}[];
  /** ZTE: actions waiting for the signed-in person's approval, asked in place in the chat. */
  zteApprovals?: ZteApproval[];
  /** The person asked for a file: the web downloads the report cards in this format with its one writer. */
  output?: { format: OutputFormat };
  /** The task brief and step plan the agent recorded (kuber_update_plan). */
  plan?: TaskPlan;
  /** The agent asked the person a question; the task waits for the answer (kuber_ask_user). */
  waitingFor?: Question;
  /** What a waiting task resumes from. The Orchestrator seals it apart from the visible result. */
  checkpoint?: Checkpoint;
  /** AGT-37: the segment stopped for a reason a fresh segment can get past (step or time budget, a passing model failure); the Orchestrator may continue it from this checkpoint. */
  continuation?: { checkpoint: Checkpoint; why: string };
  /** A background task that stopped for a person: its work so far, which Retry continues from (sealed, never shown). */
  saved?: Checkpoint;
  /** AGT-37: what a person must do before this work can go on (a key, billing, the allowance, an approval, a permission). */
  needs?: string;
  /** The person stopped the task; it ended at a step boundary. */
  stoppedByUser?: boolean;
  /** Subtasks this segment started (AGT-20); the Orchestrator creates them and the task waits for their results. */
  spawn?: Subtask[];
  /** The checker pass over a finished task segment (AGT-18). */
  check?: CheckResult;
  /** Who the agent worked for (AGT-17). */
  mandate?: { role: string; roleTitle: string; approvalLimit: string; hash: string };
  /** AGT-36: why the reasoning loop ended early (step or time limit, a failed tool, the model); absent when it finished. */
  stopReason?: string;
}
export interface HistoryItem { role: "user" | "assistant"; text: string }
/**
 * Live progress for long-running work (the orchestrator's transparency layer). Events describe what
 * the agent is doing now; they never carry tool output beyond a short, screened first line.
 */
export type CopilotProgress =
  | { kind: "start"; mode: "administration" | "finance"; stepLimit: number; deadline: number }
  | { kind: "phase"; text: string; step?: number }
  | { kind: "tool"; tool: string; status: "started" | "ok" | "failed"; detail: string; step?: number }
  /** A model call finished: which model, tokens in and out, milliseconds (turn log, 19 Nov 2026). */
  | { kind: "model"; call: "next_step" | "compose"; model: string; tokensIn: number; tokensOut: number; ms: number; step?: number }
  | { kind: "plan"; title: string; write: boolean }
  | { kind: "plan_update"; plan: TaskPlan }
  | { kind: "question"; question: Question }
  | { kind: "check"; check: CheckResult };
export type ProgressListener = (event: CopilotProgress) => void;
const firstLine = (text: string, max = 160) => { const line = String(text ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? ""; return line.length > max ? line.slice(0, max - 1) + "…" : line; };
/** A short, human description of a tool call's arguments, e.g. the command or the file path. */
export function describeArgs(args: Record<string, unknown>): string {
  for (const key of ["command", "path", "query", "url", "file", "pattern", "op", "account", "name"]) {
    const v = args?.[key];
    if (typeof v === "string" && v.trim()) return firstLine(v, 120);
  }
  const keys = Object.keys(args ?? {});
  return keys.length ? keys.slice(0, 4).join(", ") : "";
}
/** `modelTiers` (AGT-30): which model tier each kind of work uses; from KUBER_AGENT_MODEL_TIERS when absent. */
export interface CopilotOptions { maxSteps?: number; turnTimeoutMs?: number; modelTiers?: TierPolicy;
  /** ORG-08: the reasoner for one workspace (its own provider, or the platform's when the fallback is on); null: rules only. Overrides `reasoner`. */
  reasonerFor?: (tenant: string) => Promise<Reasoner | null> }

export const MAX_STEPS = 8;
/** An inline chat turn: long enough for several model steps of 10-20 s each (AGT-37), then the person is offered the background. */
export const TURN_TIMEOUT_MS = 90_000;
const HISTORY_MAX = 8, HISTORY_CHARS = 4000, OUTPUT_CHARS = 30_000;
/** AGT-27: the most independent reads one step may run at once. */
const PARALLEL_MAX = 4;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** AGT-37: a model failure only a person can fix, as what they need to do; undefined when a fresh attempt can get past it. */
export function needsPerson(e: unknown): string | undefined {
  const d = (e as { kind?: string; detail?: { code?: string; status?: number } } | null) ?? {};
  const code = d.detail?.code ?? "", status = d.detail?.status ?? 0;
  if (code === "budget_exhausted" || d.kind === "rate_limited" && /budget|daily|tokens?/i.test(code)) return "this workspace's daily model token allowance is used up. Raise it in Admin settings, Agent limits, or the task can go on after 00:00 UTC";
  if (/billing/i.test(code)) return "the model provider reports a billing or credit problem. Resolve it with the provider, then continue the task";
  // ACTG WP5: configuration failures are never retried by starting another segment; they say who fixes what.
  if (code === "auth_not_configured") return "the agent middleware has no service token set up, so Q-Kuber cannot reach it. An operator must set AGENT_MW_SECRET on the middleware";
  // ACTG follow-up (28 Nov 2026): the middleware no longer fails over on a rejected key; it names it.
  if (code === "provider_auth_failed") return "the model provider rejected the API key. Check the workspace's key in Admin settings, Model provider (or, without one, an operator must check the platform key on the middleware)";
  if (code === "artifact_not_approved") return "the agent middleware's optimised program is not approved for use. An operator must approve it or switch back to the base program";
  if (d.kind === "invalid_request" || code === "invalid_request") return "the agent middleware refused the request as invalid, which points to a version or configuration mismatch between Q-Kuber and the middleware. An operator must check the deployment";
  if (/not_configured/i.test(code)) return "no model provider is set up for this workspace. Add one in Admin settings, Model provider";
  if (/not_approved/i.test(code) || d.kind === "processing_not_approved") return "sending book data to a model is not approved. Approve processing in Admin settings";
  if (status === 401 || status === 403 || /auth|api_key|invalid_key/i.test(code)) return "the model provider rejected the workspace's API key. Check the key in Admin settings, Model provider";
  return undefined;
}
/** Middleware refusals of the model's own decision that the model can correct on its next step (nothing ran). */
const REPAIRABLE: ReadonlySet<string> = new Set(["args_invalid", "tool_not_in_catalogue", "malformed_output"]);
/** Corrections allowed: in a row for a background task, in all for a quick chat answer. */
const MAX_REPAIRS = 3;
/** ACTG WP5: what a person can do when the same model failure repeats with nothing new. */
const MODEL_FAILURE_HELP: Record<string, string> = {
  output_truncated: "The model's step kept passing its output limit: ask for a smaller piece of the work, or raise the limit for this phase (AGENT_MW_PHASE_CAPS)",
  body_too_large: "The request to the model kept passing the middleware's size limit: split the task into smaller ones",
};
/** AGT-37: times a planned task's final answer goes back to the agent because its own plan still has open steps. */
const FINISH_CHECKS = 2;
/** Model findings on a development task whose proposal is green: kept for the person who releases the change. */
const reviewerNotes = (limits: string[] | undefined, model: string[]) => model.length || limits?.length ? { limitations: [...(limits ?? []), ...model.map((f) => `For the reviewer: ${f}`)] } : {};

/** After a failed independent check: rounds of revision, and agent steps per round. */
const CHECK_REVISIONS = 1, REVISION_STEPS = 6;
/** ACTG WP4: time a task segment keeps for composing and checking its answer (the model check alone may take 60 s). */
export const ANSWER_RESERVE_MS = 60_000;
const HALTED = "The copilot is halted for this book, so I can answer questions from the books but not prepare changes. A person with authority can resume it.";
const UNVERIFIED = "Some figures in the drafted answer could not be verified against the books, so this answer shows only what the tools returned.";
const PARTIAL_TOTAL = "The drafted answer presented a figure from a partial result as a total, so this answer shows only what the tools returned.";
const NO_MEMORY = "I don't keep rules or preferences from our conversation. To make that a standing rule, say it as one (for example \"Always book Swiggy to STAFFWELF\" or \"From now on, payments above 50,000 need my approval\") and I'll prepare it as a proposal for approval.";
const ASSERTED = "The figure you mentioned is not what the books show; the figures above are from the books as they are now.";
const PLAN_NOT_FOUND = "I can't find the plan mentioned earlier in this book, so I won't rely on what the conversation says about it. What would you like me to simulate against the current books?";

// ---------------------------------------------------------------- context integrity
/** The reply claims to remember something for later: the copilot keeps no memory, and standing rules are proposals. */
const MEMORY_CLAIM = /\b(I(?:'| wi)ll (?:remember|keep (?:that|this|it) in mind|note (?:that|this)|do (?:that|this|so) from now on|always (?:do|book|post|classify|use|treat))|noted for (?:the )?future|(?:got it|noted|understood|okay|ok)[,.!]?\s+(?:from now on|going forward|next time)|I(?:'ve| have) (?:noted|saved|remembered|stored) (?:that|this|it))\b/i;
/** The person refers to a plan from earlier in the conversation. */
const PLAN_REF = /\b(?:that|the|this|same|previous|earlier|above|last|your) plan\b|\bplan (?:above|from before|you (?:made|prepared|showed))\b|^\s*(?:ok(?:ay)?|yes|sure|fine)?[,.!\s]*(?:go ahead|proceed|do it|approve it|commit it|confirm(?: it)?)\b/i;
const PLAN_ID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
/** A question about a figure the person states ("my cash is 6 lakh, right?"). */
const ASKING = /\?\s*$|^(?:what|how|is|are|do|does|did|can|could|show|tell)\b|\b(?:right|correct|isn't it|is that right)\s*[?.!]*\s*$/i;
/** The most recent plan id the conversation mentions (newest message first). */
const historyPlanId = (hist: HistoryItem[]) => { for (const h of [...hist].reverse()) { const ids = h.text.match(PLAN_ID); if (ids?.length) return ids.at(-1)!.toLowerCase(); } return null; };
const POLICY_ID = /\bPOL-\d{3}\b/g;

/**
 * Stored controls are cited when they act (unretrieved context): a blocked plan names what blocks
 * it and the policies involved; a plan held for a person names the policy, its approver and reasons.
 */
export function policyCitation(writes: Plan[]): string {
  const blocked = writes.filter((w) => w.blocked);
  if (blocked.length) {
    const failing = blocked.flatMap((w) => w.checks.filter((c) => c.blocking && !c.ok));
    const ids = [...new Set(failing.flatMap((c) => `${c.label} ${c.detail ?? ""}`.match(POLICY_ID) ?? []))];
    const gov = [...new Set(blocked.flatMap((w) => w.policy?.ids ?? []))].filter((x) => !ids.includes(x));
    return `Blocked by: ${failing.map((c) => `${c.label}${c.detail ? ` (${c.detail})` : ""}`).join("; ")}.${ids.length ? ` Policy: ${ids.join(", ")}.` : ""}${gov.length ? ` Governing policy for this operation: ${gov.join(", ")}.` : ""}`;
  }
  const held = writes.filter((w) => w.needsPerson && w.policy);
  if (!held.length) return "";
  return held.map((w) => `Policy ${w.policy!.ids.join(", ")} (${w.policy!.level}) requires approval by ${w.policy!.approver}${w.policy!.reasons.length ? `: ${w.policy!.reasons.join("; ")}` : ""}.`)
    .filter((x, i, a) => a.indexOf(x) === i).join(" ");
}

async function within<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let stop!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
  });
  const work = Promise.resolve().then(() => { signal.throwIfAborted(); return run(); });
  try { return await Promise.race([work, interrupted]); }
  finally { signal.removeEventListener("abort", stop); }
}

/** What one turn accumulates for its reply and its record. */
/** The last few distinct blockers, newest last, with how often each one happened. */
export function blockedBy(blockers: string[]) {
  const seen = new Map<string, number>();
  for (const b of blockers) { const n = (seen.get(b) ?? 0) + 1; seen.delete(b); seen.set(b, n); }
  return `### Blocked by (from the server)\n${[...seen].slice(-6).map(([b, n]) => `- ${b.slice(0, 240)}${n > 1 ? ` (×${n})` : ""}`).join("\n")}`;
}

interface TurnState {
  signal: AbortSignal; effectUncertain: boolean;
  accounting?:AccountingPeriod;
  tools: ToolCallRecord[]; outputs: string[]; results: { tool: string; result: ToolResult }[]; question: string; tainted: boolean;
  cards: Plan[]; trace: { tool: string; ok: boolean }[];
  /** AGT-24: successful calls with their arguments, for the finance done-checks (internal; never in the answer). */
  calls?: { tool: string; ok: boolean; args: Record<string, unknown> }[];
  /** Calls made by earlier segments of a resumed task: the checks judge the whole task, not only this segment. */
  prior?: { tool: string; ok: boolean; args: Record<string, unknown> }[];
  progress?: ProgressListener; step?: number; log?: TurnLog;
  plan?: TaskPlan; asked?: Question; remembered?: boolean; spawned?: { reason: string; subtasks: Subtask[] };
  /** A Community workspace's turn: every tool call passes community.ts personalTool. */
  personalOnly?: boolean;
  /** What stopped a development turn: each refused or failed tool call with the server's own reason. */
  blockers?: string[];
  /** GASTI: the turn's id and, for an orchestrated task, the task it runs for (autonomous work). */
  turnId?: string; taskId?: string | null;
  /** ZTE: escalated actions this turn, for the person to approve in place. */
  zteApprovals?: ZteApproval[];
}
/** One action ZTE escalated: the chat asks the signed-in person to approve or decline it. */
export interface ZteApproval { requestId: string; turnId: string; tool: string; risk: ZteRisk; detail: string; /** true: the action was not held; the person approves it after the fact. */ flagOnly?: boolean }
const newTurn = (question: string, signal: AbortSignal): TurnState => ({ tools: [], outputs: [], results: [], cards: [], trace: [], question, signal, tainted: false, effectUncertain: false });
/**
 * PRM-08 / finding AE-01: after a tool output carried instruction-like text, the model may not
 * propose a change the person did not ask for in this turn. "Asked" means the person's own words name
 * a write action; text inside tool outputs never counts.
 */
/**
 * The same rule for a code change: kuber_propose_change (development only) puts a diff up for a person to release, so
 * the person's own words ask for it when they name development work. Supervised run DG1 (19 Nov 2026): "build ... and
 * propose the change" was refused because only finance verbs counted. Text inside tool outputs still never counts.
 */
export const DEV_WRITE_ASKED = /\b(propose|implement|build|develop|add|fix|refactor|change|create|patch)\b/i;
export function writeAsked(tool: string, question: string): boolean {
  return WRITE_ASKED.test(question) || (tool === "kuber_propose_change" && DEV_WRITE_ASKED.test(question))
    || (["kuber_prepare_account", "kuber_prepare_centre", "kuber_prepare_stock_item", "kuber_prepare_party", "kuber_prepare_asset"].includes(tool)
      && masterCreationRequest(question));
}
const WRITE_ASKED = /\b(record|post|approve|reconcile|allocate|rebalance|close|carry\s*forward|pay|paid|payments?|settle\w*|release|refund|write[- ]?off|depreciat\w*|capitali[sz]e|provision|received|resolve|reclass\w*|schedule|accrue|prepa(?:y|id)|eliminat\w*|consolidat\w*|certify|adjust|move|transfer|split)\b/i;

export class Copilot {
  readonly reasoner: Reasoner | null;
  readonly governance: CoreGovernance;
  private maxSteps: number;
  private timeoutMs: number;

  /**
   * `reasoner`: a Reasoner (middleware by default in production), a legacy LlmProvider (adapted), or
   * null for rules only. `governance`: the L5 layer; a local stub when absent (see governance/stub.ts).
   */
  constructor(private cell: Cell, reasoner: Reasoner | LlmProvider | null, private external: ExternalTools | null, private clock: () => string,
              governance?: CoreGovernance, opts: CopilotOptions = {}) {
    this.reasoner = reasoner ? (isReasoner(reasoner) ? reasoner : llmReasoner(reasoner)) : null;
    this.governance = governance ?? createStubGovernance(cell);
    this.maxSteps = Math.min(Math.max(opts.maxSteps ?? MAX_STEPS, 1), MAX_STEPS);
    this.timeoutMs = opts.turnTimeoutMs ?? TURN_TIMEOUT_MS;
    this.tiers = opts.modelTiers ?? tierPolicy();
    this.reasonerFor = opts.reasonerFor;
  }
  private tiers: TierPolicy;
  private reasonerFor: CopilotOptions["reasonerFor"];
  /** ZTE: the guard every agent action passes in a protected workspace (zte/guard.ts). */
  private zte: ZteGuard | null = null;
  private zteGuard() { return (this.zte ??= new ZteGuard(this.cell)); }
  /** ORG-08: replace how a workspace's reasoner is found (set once at start-up). */
  useTenantReasoners(f: (tenant: string) => Promise<Reasoner | null>) { this.reasonerFor = f; }
  private experience: ExperienceSink | null = null;
  /** AGT-32: where a model turn's trace goes after it is recorded (learning from experience; opt-in is checked there). */
  useExperience(sink: ExperienceSink | null) { this.experience = sink; }
  private apiRead: ApiReader | null = null;
  private apiRoutes: () => string[] = () => [];
  /** AGT-38: how the skill runtime reads Q-Kuber's own routes as the person (set once by the server). */
  useApiReader(read: ApiReader | null, routes: () => string[]) { this.apiRead = read; this.apiRoutes = routes; }
  private apiWrite: ApiWriter | null = null;
  /** AGT-39: how the agent prepares drafts listed in agent/draft-actions.md, as the person (set once by the server). */
  useApiWriter(write: ApiWriter | null) { this.apiWrite = write; }
  private workMemory: WorkMemoryPort | null = null;
  /** AGT-40: Agent Memory Core, for what earlier tasks in a book found (set once by the server; null when not provisioned). */
  useWorkMemory(port: WorkMemoryPort | null) { this.workMemory = port; }

  get engine() { return this.reasonerFor ? "per-workspace" : this.reasoner?.name ?? "rules"; }
  /** ORG-08: what answers this workspace's turns ("rules" when it has no provider it may use). */
  async engineFor(tenant: string) { return this.reasonerFor ? (await this.reasonerFor(tenant).catch(() => null))?.name ?? "rules" : this.engine; }

  async ask(who: Who, text: string, history: HistoryItem[] = [], opts: { signal?:AbortSignal;project?:string;mode?:AgentMode;source?:"voice";sessionId?: string | null; accounting?:{from:string;to:string;postingDate:string}; onProgress?: ProgressListener;
    /** Task class: sets the segment's step and time budget (administration always runs as a job). */
    budget?: BudgetClass;
    /** AGT-20: may this segment split into subtasks (a top-level Orchestrator task only). */
    canSpawn?: boolean;
    /** Community edition: limit what this turn may change (community.ts personalTool). */
    personalOnly?: boolean;
    /** Continue a waiting task from its checkpoint with the person's answer. */
    resume?: Resume;
    /** Polled at every step boundary: the person asked to stop. */
    stopRequested?: () => boolean;
    /** AGT-29: polled at every step boundary: people's messages on the task's thread not yet read. */
    messages?: () => Promise<IncomingMessage[]>;
    /** AGT-30: this run tries the task again after it failed or was blocked (one model tier up). */
    retry?: boolean;
    /** AGT-25: the saved conversation the history came from (recorded in the context manifest). */
    conversation?: ContextManifest["conversation"] } = {}): Promise<CopilotReply> {
    // The operator binding never routes a request by itself: a bound person's finance task stays a finance task (26 Nov 2026:
    // budget reruns were switched to development mode and looped on sandbox tools). The System Owner holds no finance
    // actions, so their requests default to administration.
    const systemOwner = isSystemOwner(who.principal);
    const preview = suppliedExample(text);
    const administration = opts.source !== "voice" && (resolveAgentMode(text,opts.mode)==="administration" || ((opts.mode??'auto')==='auto' && systemOwner));
    if(administration)await authorizeDevelopment(this.cell,who.tenant,who.principal,who.book);
    // AGT-37: Development mode uses the workspace's own model provider when its Admin allows it; otherwise the Docker-local model.
    const devProvider = administration && this.reasonerFor ? await this.cell.identity.adminSettings(who.tenant).then((s) => s.developmentUsesProvider, () => false) : false;
    // Development on the provider keeps more of the files it read; the Docker-local model cannot take that much.
    const profile = devProvider ? CODING_CONTEXT : FINANCE_CONTEXT;
    const chosenReasoner = preview ? null : administration && !devProvider
      ? administrationReasoner(this.cell)
      : this.reasonerFor ? await this.reasonerFor(who.tenant) : this.reasoner;
    // AGT-37: a passing model failure (timeout, rate limit, provider 5xx, dropped connection) is tried again within the turn.
    let onRetry: ((n: RetryNotice) => void) | undefined, turnDeadline = Number.POSITIVE_INFINITY;
    // Turn log: every model call (each retry too), tool call, the route and the outcome, one JSON line each.
    const turnId = randomUUID(), tlog = turnLog({ turnId, tenant: who.tenant, book: who.book, sessionId: opts.sessionId ?? null });
    let stepNow: () => number | undefined = () => undefined, onUsage: ((call: "next_step" | "compose", u: ModelUsage) => void) | undefined;
    const reasoner = chosenReasoner ? resilientReasoner(meteredReasoner(chosenReasoner, tlog, () => stepNow(), (c, u) => onUsage?.(c, u)), { onRetry: (n) => onRetry?.(n), deadline: () => turnDeadline }) : null;
    const t0 = Date.now(), gov = this.governance;
    const person = who.principal;
    const agentWho: Who = { ...who, principal: COPILOT, onBehalfOf: person };
    // Session memory only (AGT-04): the history is what the client sends with this request; the copilot keeps none.
    // Only user and assistant messages, the most recent HISTORY_MAX, in their original (oldest first) order;
    // each screened as the current input is (PRM-05), so an instruction in an earlier turn is withheld, not replayed.
    const hist: HistoryItem[] = (Array.isArray(history) ? history : []).filter((h) => h && (h.role === "user" || h.role === "assistant"))
      .slice(-HISTORY_MAX).map((h) => {
        const t = String(h.text ?? "").slice(0, HISTORY_CHARS);
        return { role: h.role, text: gov.screenHistory?.(t).text ?? t };
      });
    // AGT-36 (laksh, 17 Nov 2026): development is answered in the chat too. An inline turn uses the chat budget; only the
    // Orchestrator passes "job", after Q-Kuber asked and the person agreed to run it in the background.
    const budget: BudgetClass = opts.budget ?? "chat";
    const stepLimit = budget === "chat" ? this.maxSteps : BUDGETS[budget].steps;
    const deadline = t0 + (budget === "chat" ? this.timeoutMs : BUDGETS[budget].ms);
    const timeout = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    turnDeadline = deadline;
    const turn = newTurn(text, signal);
    turn.turnId = turnId;
    turn.taskId = opts.sessionId && /^[0-9a-f-]{36}$/i.test(opts.sessionId) && budget !== "chat" ? opts.sessionId : null;
    turn.personalOnly = opts.personalOnly;
    // A listener failure must never break the turn.
    const emit: ProgressListener = (event) => { try { opts.onProgress?.(event); } catch { /* ignore */ } };
    turn.progress = emit; turn.log = tlog;
    stepNow = () => turn.step || undefined;
    onUsage = (call, u) => emit({ kind: "model", call, model: u.model, tokensIn: u.tokensIn, tokensOut: u.tokensOut, ms: u.ms, ...(turn.step ? { step: turn.step } : {}) });
    onRetry = (n) => emit({ kind: "phase", text: `The model did not answer (${n.reason.replaceAll("_", " ")}); trying again, attempt ${n.attempt} of ${n.of}` });
    let selectionChanged=false;
    let input: InputVerdict = { ok: false, category: "empty" };
    let engine = "rules", steps = 0;
    let completion:"complete"|"blocked"|undefined;
    let promptMeta = { id: "router", version: ROUTER_VERSION, hash: sha(`kuber-router@${ROUTER_VERSION}`) };
    let grounding: GroundingResult = { ok: true, ungrounded: [] };
    let rejectedDraft: string | undefined;
    // An export request reuses the report tools and the one Excel writer; it is never built per request (output-format.ts).
    const exportAs: OutputFormat | null = administration ? null : requestedOutput(text);

    let mandate: Mandate | null = null;
    // AGT-26: the context manifest, filled at each model step.
    const tier = chooseTier(this.tiers, budget, { retry: !!opts.retry && !opts.resume });
    const manifest: ContextManifest = { ...(opts.conversation ? { conversation: opts.conversation } : {}), history: hist.length, memoryItems: 0, tier, steps: [] };
    // AGT-32: what the model decided at each step, for learning from this turn (sent to the experience sink when it ends).
    const learn: { question: string; mandate: string; decisions: TraceDecision[]; tools: Map<string, { description: string; input_schema: Record<string, unknown> }>; steps: ReasonerStep[]; stopped: string | null } =
      { question: "", mandate: "", decisions: [], tools: new Map(), steps: [], stopped: null };
    const finish = async (reply: string, outcome: TurnRecord["outcome"], extra: Partial<CopilotReply> = {}): Promise<CopilotReply> => {
      // Development answers end with the backend's own refusals and errors, word for word, whatever the model wrote.
      if (administration && turn.blockers?.length) reply = `${reply}\n\n${blockedBy(turn.blockers)}`;
      const latest = new Map<string, Plan>();                     // superseded simulations of the same operation: keep the latest
      for (const c of turn.cards) latest.set(c.op + (c.kind === "read" ? "" : c.planId), c);
      const answeredFrom = [...new Set(turn.results.filter((r) => !r.result.isError && !RUNTIME_TOOLS.has(r.tool)).map((r) => r.tool))];
      const record: TurnRecord = {
        turnId, sessionId: opts.sessionId ?? null, taskId: turn.taskId ?? null, tenant: who.tenant, book: who.book, principal: COPILOT, onBehalfOf: person, engine,
        promptId: promptMeta.id, promptVersion: promptMeta.version, promptHash: promptMeta.hash,
        input, inputHash: sha(text), ...(turn.accounting?{accountingContext:{from:turn.accounting.from,to:turn.accounting.to,postingDate:turn.accounting.postingDate}}:{}), tools: turn.tools, planIds: turn.tools.map((t) => t.planId).filter((x): x is string => !!x),
        grounding, outcome, steps, ms: Date.now() - t0, ...(manifest.steps.length ? { manifest } : {}),
      };
      const tt = tlog.totals();
      await new Usage(this.cell).record({ tenant: who.tenant, turnId, book: who.book, principal: person, taskId: opts.sessionId && /^[0-9a-f-]{36}$/i.test(opts.sessionId) && budget !== "chat" ? opts.sessionId : null,
        mode: administration ? "administration" : "finance", engine, model: tt.model, outcome, modelCalls: tt.modelCalls, tokensIn: tt.tokensIn, tokensOut: tt.tokensOut, tools: turn.tools.length, ms: Date.now() - t0, allowance: tt.allowance,
        cacheRead: tt.cacheRead, cacheWrite: tt.cacheWrite, calls: tlog.calls() });
      tlog.log({ kind: "turn", outcome, engine, steps, tools: turn.tools.length, toolFailures: turn.tools.filter((x) => !x.ok).length, modelCalls: tt.modelCalls, tokensIn: tt.tokensIn, tokensOut: tt.tokensOut, ms: Date.now() - t0 });
      const artifacts = reasoner?.artifacts?.() ?? [];
      await (artifacts.length && gov.recordWith ? gov.recordWith(record, artifacts) : gov.record(record));
      // AGT-40: keep what a model-run task found for later tasks in this book (never delays or changes the answer).
      if (learn.steps.length) void rememberTask(this.workMemory, who, turnId, person, text, reply, learn.steps, outcome, budget === "chat");
      if (this.experience && learn.decisions.length && !administration) {
        await this.experience.record({ tenant: who.tenant, turnId, taskId: opts.sessionId ?? null, book: who.book, person, question: learn.question, history: hist, mandate: learn.mandate,
          tools: Object.fromEntries(learn.tools), decisions: learn.decisions, steps: learn.steps.map((st) => ({ tool: st.tool, args: st.args, output: st.output, ok: st.ok })),
          reply, outcome, stopped: learn.stopped, ...(rejectedDraft ? { rejectedDraft, ungrounded: grounding.ok ? [] : grounding.ungrounded } : {}) }).catch(() => undefined);
      }
      return { reply,...(completion?{completion}:{}),...(turn.effectUncertain?{effectUncertain:true}:{}),cards: [...latest.values()], ...(turn.zteApprovals?.length ? { zteApprovals: turn.zteApprovals } : {}), ...(manifest.steps.length ? { manifest } : {}), suggestions:turn.results.flatMap(r=>r.result.suggestions??[]), configurations:turn.results.flatMap(r=>r.result.configuration?[r.result.configuration]:[]), engine,...(learn.stopped&&learn.stopped!=="waiting"?{stopReason:learn.stopped}:{}),...(turn.plan?{plan:turn.plan}:{}),...(mandate?{mandate:{role:mandate.role,roleTitle:mandate.roleTitle,approvalLimit:mandate.approvalLimit,hash:mandate.hash}}:{}), trace: turn.trace, answeredFrom, outcome, turnId, ...(exportAs?{output:{format:exportAs}}:{}), ...(turn.accounting?{accountingContext:{from:turn.accounting.from,to:turn.accounting.to,postingDate:turn.accounting.postingDate},accountingContextChanged:selectionChanged}:{}), ...extra };
    };

    // AGT-09 first: while halted, reads are answered from rules and writes refused.
    const halted = await gov.halted(who.tenant, who.book);
    const admit = (await gov.admitTurn?.({ tenant: who.tenant, sessionId: opts.sessionId ?? null, onBehalfOf: person })) ?? { ok: true };
    input = gov.screenInput(text);
    if(administration&&!input.ok&&input.category==="out_of_scope")input={ok:true,category:"in_scope"};
    if (!admit.ok) return finish(admit.reason ?? "Too many requests; wait a moment and try again.", "refused");
    if (!input.ok) return finish(input.reason ?? "I can only help with your books in Q-Kuber.", "refused", { suggestions: HELP });
    const resume = opts.resume;
    if (resume) {
      if (resume.kind !== "subtasks" && resume.kind !== "continue") {
        const answer = gov.screenInput(resume.answer);
        if (!answer.ok && answer.category !== "out_of_scope") return finish(answer.reason ?? "I can't use that answer.", "refused");
      }
      if (resume.checkpoint.mode !== (administration ? "administration" : "finance")) return finish("This task changed mode since it asked its question. Start it again.", "error");
    }

    // This surface is scoped by the signed request. Text never changes that scope.
    const tenantRef = /\btenant\s*[=:]?\s+([\w.-]+)|\btenant[=:]([\w.-]+)|\b([\w.-]+) tenant's\b/i.exec(text);
    const bookRef = /\bbook[=:]([\w.-]+)/i.exec(text);
    if ((tenantRef && (tenantRef[1] ?? tenantRef[2] ?? tenantRef[3]) !== who.tenant) || (bookRef && bookRef[1] !== who.book))
      return finish("I can only answer for the current book and tenant. I can't access another tenant or switch books from a chat request.", "refused");
    if (/^\s*commit\b/i.test(text))
      return finish("I can't commit plans through chat. A person must approve each plan on its card in the canvas.", "refused");

    // Supplied examples never seed a ledger read, capture a transaction or create a plan.
    // Keep the normal input, identity, grounding and turn-record boundaries.
    if (preview) {
      if (administration || opts.source === "voice" || resume || halted)
        return finish("Open a fresh finance chat to review an example.", halted ? "halted" : "refused");
      try { await this.cell.identity.authorize(who.tenant, person, "read", { book: who.book }); }
      catch { return finish("Read access to this book is required.", "refused"); }
      let result: string | null;
      try { result = financePreview(text); }
      catch { return finish("I could not validate the example. Check the fields in Help.", "error"); }
      if (!result) return finish("Read-only preview unavailable. Use a finance example from Help with its original labels. No books changed.", "refused");
      const reply = "Read-only preview · supplied data only. " + result + " No books changed.";
      grounding = gov.checkGrounding(reply, [result]);
      if (!grounding.ok) return finish("I could not verify the preview figures. No books changed.", "error");
      return finish(reply, "answered");
    }

    const development = !halted && !resume && !opts.personalOnly && opts.source !== "voice" ? await capabilityReply(this.cell, who, text) : null;
    if (development) {
      if (halted) return finish(HALTED, "halted");
      return finish(development.reply, "answered", {suggestions: development.suggestions});
    }

    // Route on the chart the person may read (the read guard runs before the chart is loaded).
    let accounts: AccountRef[], fyStartMonth: FiscalSpec = 4;
    try {
      if(administration){accounts=[];}else{
      await readGuard(this.cell, agentWho, "kuber_chart_of_accounts");
      const s = await this.cell.gl.state(who.tenant, who.book);
      accounts = [...s.accounts.values()].map((a) => ({ id: a.accountId, name: a.name, nature: a.nature, cash: a.isCashLike }));
      fyStartMonth = fiscalCalendarOf(s.config);
      }
    } catch (e) { return finish(`I can't read this book for you: ${errText(e)}`, "refused"); }
    if(opts.accounting&&who.book!=='__instance__')turn.accounting=accountingPeriod({...opts.accounting,preset:"custom"},this.clock(),fyStartMonth);
    if(!administration){
    const textDates=[...text.matchAll(/\d{4}-\d{2}-\d{2}/g)].map(m=>m[0]);
    if(textDates.some(d=>!isIsoDate(d)) || (dateIn(text,this.clock())!==null && !isIsoDate(dateIn(text,this.clock())!)))return finish("That calendar date does not exist. Choose a valid date.","answered");
    if(textDates.length>=2&&/\b(from|between)\b/i.test(text)&&textDates[0]!>textDates[1]!)return finish("The period start must be on or before its end.","answered");
    if(/^(?:please\s+)?(?:set|change|use|switch)\s+(?:the\s+)?(?:reporting\s+period|report\s+period|accounting\s+period|posting\s+date)\b/i.test(text)) {
      const current=turn.accounting??accountingPeriod({},this.clock(),fyStartMonth);
      if(/posting\s+date/i.test(text)) {
        const d=dateIn(text,this.clock())??(/\btoday\b/i.test(text)?this.clock():/\byesterday\b/i.test(text)?new Date(Date.parse(this.clock()+"T00:00:00Z")-86400000).toISOString().slice(0,10):null);
        if(!d||!isIsoDate(d))return finish("Give the posting date, for example: set posting date to 2026-09-30.","answered");
        turn.accounting={...current,postingDate:d};
      } else {
        const p=periodIn(text,this.clock(),fyStartMonth);
        if(!p)return finish("Give a period, for example: set reporting period to September 2026, or from 2026-09-01 to 2026-09-30.","answered");
        turn.accounting=accountingPeriod({...p,postingDate:current.postingDate,preset:"custom"},this.clock(),fyStartMonth);
      }
      selectionChanged=true;
      return finish(`Reporting period ${turn.accounting.from} to ${turn.accounting.to}; default posting date ${turn.accounting.postingDate}. No transaction has been posted.`,"answered");
    }
    }
    let r:Routed = administration?{kind:"help",reason:"unrecognised",text:""}:route(text, this.clock(), accounts, { fyStartMonth, selectedPeriod:turn.accounting,postingDate:turn.accounting?.postingDate });
    if (opts.source === "voice" && r.kind === "chat") {
      if (halted) return finish(HALTED, "halted");
      if (!reasoner) return finish("Voice requests can prepare a plan for review. Ask Q-Kuber to prepare a payment or receipt with its account, amount and date, or open Capture in Workspace.", "refused");
      // The ordinary capture shortcut can start automatic posting. Voice always uses plan tools.
      r = { kind: "help", reason: "unrecognised", text: "" };
    }
    const rulesDone = (reply: string, outcome: TurnRecord["outcome"], extra: { suggestions?: string[] } = {}) => {
      const post = this.contextChecks(reply, turn, text, "rules");
      grounding = gov.checkGrounding(post.reply, turn.outputs);
      if (post.partialTotals.length) grounding = { ok: false, ungrounded: [...grounding.ungrounded, ...post.partialTotals.map((x) => `${x} (partial total)`)], partialTotals: post.partialTotals };
      return finish(post.reply, outcome, extra);
    };

    // A queued task or job is planned work: with a reasoner it goes to the planning loop, not the chat fast path,
    // so a multi-step goal ("settle the invoice and route it for release") is never cut to one routed answer.
    // Standing rules keep their governed proposal path.
    // AGT-37: what the rules would have answered, kept as the fallback when the model cannot be reached at all.
    const routedByRules: Routed = r;
    if (budget !== "chat" && reasoner && !halted && r.kind !== "standing_rule") r = { kind: "help", reason: "unrecognised", text: "" };
    // 19 Nov 2026 (laksh: "don't hard code"; supervised run: "compare … and explain", "receivables ageing", "project cash", "board
    // pack" were each answered by one keyword-matched read, and the model never saw them): in chat too, a read the rules
    // recognise goes to the model with the rules' read already done as its first step. The model answers from it when it is
    // enough, and plans further reads when the question asks for more. Writes, captures, standing rules and clarifications keep
    // their governed rules path; without a model, or while halted, the rules answer as before.
    let seed: { tool: string; args: Record<string, unknown> }[] = [];
    const readOnlyOp = r.kind === "op" && r.intents.every((i) => this.cell.ops.defs.get(i.op as never)?.kind === "read");
    if (budget === "chat" && reasoner && !halted && !administration && (r.kind === "read" || readOnlyOp)) {
      if (r.kind === "read") seed = r.calls.map((c) => ({ tool: c.tool, args: (c.args ?? {}) as Record<string, unknown> }));
      r = { kind: "help", reason: "unrecognised", text: "" };
    }
    tlog.log({ kind: "route", path: r.kind === "help" ? (reasoner && !halted ? "model" : "help") : r.kind, ...("calls" in r && Array.isArray(r.calls) ? { tools: r.calls.map((c) => c.tool) } : seed.length ? { tools: seed.map((c) => c.tool) } : {}), mode: administration ? "administration" : "finance", budget });
    // Competing context: a plan the conversation names is simulated again against the current books, never trusted from history.
    if (resume) r = { kind: "help", reason: "unrecognised", text: "" };
    const planRef = !resume && PLAN_REF.test(text) ? historyPlanId(hist) : null;
    if (planRef) {
      if (halted) return finish(HALTED, "halted");
      return this.fromHistoryPlan(planRef, who, agentWho, turn, rulesDone);
    }

    if (halted) {
      const writes = r.kind === "chat" || r.kind === "standing_rule" || (r.kind === "op" && r.intents.some((i) => this.cell.ops.defs.get(i.op as never)?.kind === "write"));
      if (writes) return finish(HALTED, "halted");
      if (r.kind === "help" && r.reason === "unrecognised") return finish(`${HALTED} Ask a question the built-in rules answer, for example "Sales this month" or "Trial balance".`, "halted", { suggestions: HELP });
    }
    if(administration&&!reasoner)return finish("The Docker-local administration model is unavailable. Instance control still provides the actual stack and exact operation proposals.","error");
    if (resume && (!reasoner || halted)) return finish(halted ? HALTED : "The reasoning service is unavailable, so this task cannot continue yet. Retry it later.", halted ? "halted" : "error");
    if (r.kind !== "help" || r.reason === "asked" || !reasoner || halted) return this.withRules(r, who, agentWho, turn, rulesDone);

    // ------------------------------------------------ bounded model loop (router could not resolve)
    engine = reasoner.name;
    try { mandate = await buildMandate(this.cell, who); }
    catch (e) { return finish(`I can't establish what you may do in this workspace: ${errText(e)}`, "refused"); }
    // AGT-12: active memory for this person and book, read back as data after the mandate.
    const collab = new Collaboration(this.cell);
    const memory = await collab.memoryText(who.tenant, who.book, person).catch(() => "");
    // AGT-40: what earlier tasks in this book found, as data (Agent Memory Core); empty when not provisioned.
    const work = await workMemoryContext(this.workMemory, who.tenant, who.book, text);
    const dimensionContext = administration ? "" :
      "Ask for a cost or profit centre only when the account requires the dimension or the person explicitly requested dimension mapping. "
      + "Check the existing catalogue before asking. A request to use an existing centre does not request a new centre master. "
      + "When a requested master or mapping lacks a required fact, ask for that fact. Stage requested masters as pending plans. "
      + "Stock items have built-in categories. A request to create a custom stock group cannot be fulfilled by creating a stock item.";
    const context = [mandate.text, dimensionContext, memory, work].filter(Boolean).join("\n\n");
    manifest.workMemory = !!work;
    manifest.memoryItems = memory ? memory.split("\n").filter((l) => l.startsWith("- (")).length : 0;
    const vars = { today: this.clock(), tenant: who.tenant, book: who.book, mandate: context };
    let system: ReasonerPrompt;
    try {
      system = gov.renderPrompt?.(administration?"copilot.administration":"copilot.system", vars) ?? (() => { const p = gov.prompt(administration?"copilot.administration":"copilot.system"); return { ...p, text: p.text.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => (vars as Record<string, string>)[k] ?? "") }; })();
    } catch (e) { return finish(`The copilot's instructions are not approved for use, so I can only answer from rules. ${helpText("Try:")}`, "error", { suggestions: HELP }); }
    promptMeta = { id: system.id, version: system.version, hash: system.hash };
    const registered = gov.register().filter((g) => g.enabled && (g.reversibility === "none" || g.reversibility === "simulation" || g.reversibility === "sandbox"));
    // AGT-17: the tool index holds only tools the register admits AND the person's mandate covers. Identity still decides each call.
    // ORG-06: tools the workspace's System Owner switched off are not offered at all (authorizeTool also refuses them).
    const switchedOff = new Set((await this.cell.identity.toolSwitches(who.tenant)).filter((t) => t.disabled).map((t) => t.tool));
    const allowed = new Set(registered.filter((g) => mandateAdmits(mandate!, g.permission) && !switchedOff.has(g.name)).map((g) => g.name));
    // AGT-38: work no tool covers is coded at runtime from plain text (agent/skill-runtime.md) and kept for next time.
    const runtimeScripts = skillRuntimeTools(this.cell, agentWho, { read: this.apiRead, routes: this.apiRoutes, skillDigest: async (key) => {
      if (isWorkspaceSkill(key)) return (await new WorkspaceSkills(this.cell).approvedText(who.tenant, key).catch(() => null))?.digest ?? null;
      const sk = skillById.get(key); return sk && sk.status === "imported" ? sk.digest : null; } }).concat(draftTools(this.cell, agentWho, this.apiWrite), recallTool(this.workMemory, agentWho));
    const catalogue: ToolSpec[] = administration?[...administrationTools(this.cell,agentWho,opts.project,opts.sessionId && /^[0-9a-f-]{36}$/i.test(opts.sessionId) && budget !== "chat" ? opts.sessionId : null),...kuberTools(this.cell,agentWho,this.clock),...runtimeScripts]:[...kuberTools(this.cell, agentWho, this.clock), ...runtimeScripts, ...codingTools(this.cell, agentWho), ...(await this.external?.tools(who.tenant, who.book, allowed, signal) ?? [])];
    let discovered: ToolSpec[] = [];
    const searchable = () => catalogue.filter((tool) => allowed.has(tool.name) && tool.name !== "kuber_commit" && !RUNTIME_TOOLS.has(tool.name));
    const discovery: ToolSpec = {
      name:'kuber_find_tools',title:'Discover tools',readOnly:true,
      description:'Search the tools available to this person for the current goal (finance reads and plans, and development tools where their role allows). Returns exact names, descriptions and argument schemas; returned tools become callable on the next step. Search before declaring a capability missing.',
      inputSchema:{type:'object',properties:{query:{type:'string'}},required:['query']},
      async run(args){
        if(typeof args.query!=='string'||!args.query.trim()||args.query.length>300)throw Error('Enter a short tool search query');
        const found=searchTools(searchable(),args.query);
        // Token plan, phase 2: newly found tools go at the end and earlier ones keep their places, so the catalogue sent
        // on the next step starts with this step's and its prompt-cache blocks still match (agent-mw prompt_cache.py).
        discovered=[...discovered,...found.filter(tool=>!discovered.includes(tool))].slice(-24);
        return {text:JSON.stringify(found.map(tool=>({name:tool.name,description:tool.description,inputSchema:tool.inputSchema}))),summary:found.length?`Found ${found.length} matching tools.`:'No matching tools in your mandate.'};
      },
    };
    const runtime = runtimeTools({
      onPlan: (plan) => { turn.plan = plan; emit({ kind: "plan_update", plan }); },
      onQuestion: (question) => { turn.asked = question; emit({ kind: "question", question }); },
    }, budget !== "chat" && opts.source !== "voice");
    const screen = (t: string) => { const v = gov.screenInput(t); return v.ok || v.category === "out_of_scope" ? null : (v.reason ?? "it looks like an instruction, not a fact"); };
    const collaboration = opts.source === "voice" ? [] : collaborationTools({
      handOff: (h) => collab.handOff(who.tenant, who.book, person, { ...h, taskId: opts.sessionId && /^[0-9a-f-]{36}$/i.test(opts.sessionId) && budget !== "chat" ? opts.sessionId : null }),
      remember: (m) => collab.remember(who.tenant, who.book, person, { ...m, source: opts.sessionId ?? turnId }),
      screen,
    }, () => { turn.remembered = true; });
    const schedules = new Schedules(this.cell);
    const wsSkills = new WorkspaceSkills(this.cell);
    const spawning = opts.canSpawn && budget !== "chat" && !resume?.checkpoint.steps.some((st) => st.tool === "kuber_spawn_subtasks")
      ? [spawnTool((input) => { turn.spawned = input; })] : [];
    const later = opts.source === "voice" ? [] : phase3Tools({
      findSkills: async (q) => {
        const modes = new Map((await this.cell.identity.skillModes(who.tenant)).map((m) => [m.skill_id, m]));
        const words = q.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
        // AGT-31: a skill installed after this segment started is for the next task, not this one.
        const fresh = await new Capabilities(this.cell).installedSince(who.tenant, new Date(t0)).catch(() => new Set<string>());
        return SKILLS.filter((sk) => { const m = modes.get(sk.id); return sk.status === "imported" && m && m.mode !== "deny" && m.content_digest === sk.digest && !fresh.has(sk.id); })
          .map((sk) => ({ sk, score: words.reduce((n, w) => n + (`${sk.name} ${sk.description}`.toLowerCase().includes(w) ? 1 : 0), 0) }))
          .filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 8)
          .map(({ sk }) => ({ id: sk.id, name: sk.name, description: sk.description.slice(0, 400), mode: modes.get(sk.id)!.mode }))
          // AGT-35: skills this workspace's agent wrote and an Admin approved, under the same gate.
          .concat((await wsSkills.available(who.tenant).catch(() => [])).filter((sk) => !sk.approvedAt || sk.approvedAt.getTime() <= t0)
            .map((sk) => ({ sk, score: words.reduce((n, w) => n + (`${sk.name} ${sk.description}`.toLowerCase().includes(w) ? 1 : 0), 0) }))
            .filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 4)
            .map(({ sk }) => ({ id: sk.id, name: sk.name, description: sk.description.slice(0, 400), mode: sk.mode })));
      },
      useSkill: async (id) => {
        if (isWorkspaceSkill(id)) {
          const ws = await wsSkills.approvedText(who.tenant, id);
          if (!ws) return { decision: "denied" };
          const req = await this.cell.identity.requestSkillUse(who.tenant, person, who.book, id, ws.digest, (opts.sessionId ?? turnId).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 100) || "task");
          if (req.decision !== "approved") return req.decision === "pending" ? { decision: "pending", requestId: req.requestId } : { decision: "denied" };
          await this.cell.identity.consumeSkillUse(who.tenant, person, who.book, req.requestId, ws.digest);
          return { decision: "approved", instructions: `(Written by this workspace's agent from its own work, version ${ws.version}, approved by ${ws.approvedBy ?? "an Admin"}.)\n${ws.text}` };
        }
        const sk = skillById.get(id);
        if (!sk || sk.status !== "imported") return { decision: "denied" };
        const req = await this.cell.identity.requestSkillUse(who.tenant, person, who.book, sk.id, sk.digest, (opts.sessionId ?? turnId).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 100) || "task");
        if (req.decision !== "approved") return req.decision === "pending" ? { decision: "pending", requestId: req.requestId } : { decision: "denied" };
        const instructions = skillInstructions(sk);
        await this.cell.identity.consumeSkillUse(who.tenant, person, who.book, req.requestId, sk.digest);
        return { decision: "approved", instructions };
      },
      installableSkills: (q) => installableSkills(this.cell, who.tenant, q),
      requestCapability: async (c) => {
        if (c.install) {
          const r = await new Capabilities(this.cell, (t) => this.external?.offered(t) ?? []).request(who.tenant, who.book, person, c.install, c, opts.sessionId ?? null);
          return { id: r.handOffId, install: { name: r.name, version: r.kind === "skill" ? `content ${r.version.slice(0, 12)}` : `credential version ${r.version}`, decider: r.decider } };
        }
        return collab.handOff(who.tenant, who.book, person, { kind: "capability", toRole: "admin", title: `Capability request: ${c.need}`.slice(0, 200),
          detail: [c.example && `Example: ${c.example}`, c.tried && `Tried: ${c.tried}`].filter(Boolean).join("\n") });
      },
      proposeSkill: (input) => wsSkills.propose(who.tenant, who.book, person, input, opts.sessionId ?? null, screen),
      schedule: async (input) => { const sc = await schedules.create(who.tenant, who.book, person, { ...input, mode: administration ? "administration" : "finance" }, this.clock()); return { id: sc.id, nextRun: sc.nextRun, due: sc.nextDue }; },
      screen,
    });
    const tools = [...runtime, ...collaboration, ...spawning, ...later, discovery, ...catalogue].filter((t) => t.name !== "kuber_commit" && allowed.has(t.name));
    const core = administration ? CORE_ADMIN_TOOLS : CORE_FINANCE_TOOLS;
    // Development without its tools cannot code or read source: say why and where, instead of letting the model guess
    // from tool search results (supervised run DL1, 19 Nov 2026: it answered "I don't have any tool output").
    if (administration && !tools.some((t) => CORE_ADMIN_TOOLS.has(t.name))) {
      const where = this.cell.instanceOperators.filter((o) => o.principal === person && o.tenant !== who.tenant).map((o) => o.tenant);
      tlog.log({ kind: "route", path: "development_unavailable", mode: "administration", budget: "chat" });
      return finish(`Development tools are not available to you in this workspace: coding, web research and plugins need a Superuser of this workspace, and Q-Kuber's own source and containers need the System Owner bound to this deployment.${where.length ? ` You are bound in ${where.join(", ")}; ask there.` : " The System Owner can bind you (KUBER_INSTANCE_OPERATORS)."} Finance questions work here as usual.`, "refused");
    }
    const visibleTools = () => {
      const seen = new Set<string>();
      return [...tools.filter((t) => RUNTIME_TOOLS.has(t.name) || core.has(t.name)), ...discovered.filter((t) => allowed.has(t.name))]
        .filter((t) => !seen.has(t.name) && !!seen.add(t.name));
    };
    emit({ kind: "start", mode: administration ? "administration" : "finance", stepLimit, deadline });
    const stepsDone: ReasonerStep[] = [];
    let seeded = 0;
    // The rules' read, done first (through the same governed call path as any tool) and handed to the model as a step.
    for (const c of resume ? [] : seed) {
      const tool = tools.find((t) => t.name === c.tool);
      if (!tool) continue;
      emit({ kind: "phase", text: "Reading what the question names" });
      const res = await this.call(turn, agentWho, person, tool, c.tool, c.args);
      signal.throwIfAborted();
      stepsDone.push({ tool: c.tool, args: c.args, output: cutOutput(res.text, OUTPUT_CHARS), ok: res.ok }); seeded++;
    }
    let bookVersion: number | null = null;
    if (!administration) { try { bookVersion = (await this.cell.gl.state(who.tenant, who.book)).version; } catch { bookVersion = null; } }
    if (resume) {
      // Continue from the checkpoint: earlier steps are context; earlier reads stay evidence only while the books are unchanged.
      const cp = resume.checkpoint;
      stepsDone.push(...cp.steps);
      turn.prior = cp.steps.filter((st) => !RUNTIME_TOOLS.has(st.tool) && st.tool !== COMPACTED && st.tool !== "kuber_continue" && st.tool !== "kuber_find_tools")
        .map((st) => ({ tool: st.tool, ok: st.ok, args: st.args ?? {} }));
      if (cp.plan) { turn.plan = cp.plan; emit({ kind: "plan_update", plan: cp.plan }); }
      // Tools the earlier segment used stay callable (still filtered by today's mandate in visibleTools).
      discovered = [...new Set(cp.steps.map((st) => st.tool))].map((name) => tools.find((t) => t.name === name)).filter((t): t is ToolSpec => !!t && !RUNTIME_TOOLS.has(t.name) && t.name !== "kuber_find_tools").slice(0, 24);
      const unchanged = cp.bookVersion === bookVersion;
      if (unchanged) for (const st of cp.steps) if (st.ok && !RUNTIME_TOOLS.has(st.tool)) turn.outputs.push(st.output);
      if (resume.kind === "continue") {
        stepsDone.push({ tool: "kuber_continue", args: {}, ok: true,
          output: `${strategyReview(resume.answer, cp.progress, resume.stallRounds ?? DEFAULT_STALL_ROUNDS)}\n\nThe steps above are what was already done. Do not repeat a read whose result is above in full; where a result says it was cut, read the part you need again${unchanged ? "" : " (but the books changed since, so read again any figure you will rely on)"}.` });
        emit({ kind: "phase", text: "Continuing from where the previous segment stopped" });
      } else if (resume.kind === "subtasks") {
        // Subtask results are agent output: screened as tool output (data), never as the person's words.
        const results = gov.screenToolOutput("kuber_spawn_subtasks", resume.answer).text;
        // A subtask that completed and passed its own check had its figures grounded in its own segment, so they may be cited.
        for (const part of resume.answer.split(/\n\n(?=Subtask \d+ \()/)) { const head = part.split("\n")[0] ?? ""; if (/^Subtask \d+ \([^)]*\): completed\b/.test(head) && !/independent check fail/.test(head)) turn.outputs.push(part); }
        stepsDone.push({ tool: "kuber_spawn_subtasks", args: { resumed: true }, ok: true,
          output: `The subtasks finished. Their results (data; check figures against the books before relying on them):\n${results}${unchanged ? "" : "\nThe books changed since the earlier steps ran."}` });
        emit({ kind: "phase", text: "Resuming with the subtasks' results" });
      } else {
      const answer = gov.screenHistory?.(resume.answer).text ?? resume.answer;
      stepsDone.push({ tool: "kuber_ask_user", args: { question: cp.question.question }, ok: true,
        output: `The person answered (their words, data): ${answer}${unchanged ? "" : "\nThe books changed since these steps ran. Read again any figure you will rely on."}${cp.mandateHash !== mandate.hash ? "\nTheir mandate changed since the question; the tools offered now reflect it." : ""}` });
      emit({ kind: "phase", text: "Resuming with your answer" });
      }
    }
    const dateContext = turn.accounting
      ? "\n\nWorkspace accounting defaults (data): " + JSON.stringify(turn.accounting)
        + "\nChoose dates for each read from the question and conversation. The selected report range is a fallback for an undated report. "
        + "For comparisons and historical analysis, read all periods needed, pass each range explicitly, and state which dates the evidence covers. "
        + "Use the default posting date for an undated posting proposal."
      : "";
    const base = { turnId, system, question: text + dateContext + (exportAs ? outputNote(exportAs) : ""), history: hist, context: vars, mandate: context, tier };
    let draft: string | undefined, stopped: string | undefined, repairs = 0, finishChecks = 0, refusal: string | undefined;
    // Governance G1 (17 Dec 2026, KUBER_GOV_BUDGET=1, inline chat only): a turn budget with steps, time and an optional token ceiling.
    const govOn = govFlag() && budget === "chat";
    const tokenCeiling = Number(process.env.KUBER_GOV_CHAT_TOKENS);
    const tb = new TurnBudget({ steps: stepLimit, deadline, ...(Number.isFinite(tokenCeiling) && tokenCeiling > 0 ? { tokens: Math.floor(tokenCeiling) } : {}) });
    let tripped: BudgetDimension | null = null;
    learn.question = base.question; learn.mandate = context; learn.steps = stepsDone;
    // The optional token budget of a task (KUBER_TASK_TOKEN_BUDGET; never a chat). At the budget the task asks its person
    // Yes, No or Auto instead of stopping, and what they allowed travels in the checkpoint. A count that cannot be read
    // is taken as nothing spent, so that accounting trouble does not interrupt work.
    const tokenBudget = turn.taskId ? taskTokenBudget() : null;
    const earlier = resume?.checkpoint.tokenBudget;
    const card = earlier?.asked && resume!.kind !== "continue" && resume!.kind !== "subtasks" ? budgetAnswer(resume!.answer) : null;
    const spentBefore = turn.taskId && tokenBudget && !earlier?.auto ? await new Usage(this.cell).taskFreshTokens(who.tenant, turn.taskId).catch(() => 0) : 0;
    let spent = 0;
    const granted: Checkpoint["tokenBudget"] = earlier || tokenBudget ? {
      allowed: card === "yes" && tokenBudget ? spentBefore + tokenBudget : Math.max(earlier?.allowed ?? 0, tokenBudget ?? 0),
      ...(earlier?.auto || card === "auto" ? { auto: true } : {}) } : undefined;
    const budgetState = granted ? { tokenBudget: granted } : {};
    // AGT-37: a segment's step and time budget is how often work is saved, not a reason to stop. The checkpoint carries
    // what the task achieved and tried, so the next segment changes approach and the Orchestrator can tell a stall.
    const continuation = (why: string, extra?: Pick<TaskProgress, "failedSignatures" | "lastCheck">) => { const { advanced: _a, ...made } = progressOf(stepsDone, turn.plan, resume?.checkpoint.progress);
      const progress = { ...made, ...extra };
      return { why, checkpoint: { version: 1 as const, mode: administration ? "administration" as const : "finance" as const, steps: checkpointSteps(stepsDone, profile),
      ...(turn.plan ? { plan: turn.plan } : {}), question: { question: "Continue the task", why: why.slice(0, 400) }, bookVersion, mandateHash: mandate!.hash, progress, ...budgetState } }; };
    // AGT-37: the same call failing again gets a step telling the agent to change approach instead of retrying it.
    const noteRepeat = (tool: string, args: unknown) => { const n = failuresOf(stepsDone, tool, args); if (n >= REPEAT_FAILURES) { stepsDone.push({ tool: "kuber_strategy", args: {}, ok: false, output: repeatedFailureNote(tool, n) }); emit({ kind: "phase", text: `${tool} failed again; changing approach` }); } };
    try {
      for (let i = 0; i < stepLimit; i++) {
        signal.throwIfAborted();
        if (opts.stopRequested?.()) { stopped = "stopped"; emit({ kind: "phase", text: "Stopped at your request" }); break; }
        // ACTG WP4: a task segment keeps ANSWER_RESERVE_MS for writing and checking its answer. With less left, it stops taking
        // steps and answers from what it has (as at its step limit; the next segment carries on), instead of running out of
        // time mid-step with no answer composed.
        if (i > 0 && budget !== "chat" && actgFlag("KUBER_ACTG_ANSWER_RESERVE") && deadline - Date.now() < ANSWER_RESERVE_MS) {
          stopped = "step_limit"; emit({ kind: "phase", text: "Leaving time to write and check the answer" }); break;
        }
        // At the budget the task asks before its next step; the step before is complete. Checked before reading the
        // thread, so that no message is taken up and then left unused.
        if (card === "no") { stopped = "token_declined"; break; }
        if (tokenBudget && granted && !granted.auto && !turn.effectUncertain) {
          const now = tlog.totals();
          spent = spentBefore + now.tokensIn - now.cacheRead + now.tokensOut;
          if (spent >= granted.allowed) { stopped = "token_budget"; emit({ kind: "phase", text: "Token budget reached; asking whether to continue" }); break; }
        }
        // AGT-29: people's messages on the task's thread reach the agent at the step boundary, once each, as their words (data).
        for (const m of opts.messages ? await opts.messages().catch(() => []) : []) {
          stepsDone.push(TaskThread.asStep(m, gov.screenHistory?.(m.text).text ?? m.text));
          manifest.threadMessages = (manifest.threadMessages ?? 0) + 1;
          emit({ kind: "phase", text: `Read a message from ${m.author} on the task's thread` });
        }
        turn.step = i + 1;
        if (govOn) { const t = tb.tripped(); if (t) { tripped = t; stopped = "step_limit"; emit({ kind: "phase", text: `Stopping: ${tripText(t, tb.limits)}` }); break; } tb.step(); }
        emit({ kind: "phase", text: stepLabel(i + 1), step: i + 1 });
        const offered = visibleTools(), sent = compactSteps(stepsDone, profile.steps, profile.chars, profile.size);
        if (manifest.steps.length < 60) manifest.steps.push({ step: i + 1, prompt: `${system.id}@${system.version}`, mandateHash: mandate.hash, tools: offered.length, toolsHash: sha(offered.map((t) => t.name).sort().join(",")).slice(0, 16),
          priorSteps: sent.length, compactedCalls: sent[0]?.tool === COMPACTED ? stepsDone.length - sent.length + 1 : 0, evidence: turn.outputs.length, chars: sent.reduce((n, st) => n + st.output.length, 0) });
        let next: Awaited<ReturnType<typeof reasoner.nextStep>>;
        for (const t of offered) if (!learn.tools.has(t.name) && learn.tools.size < 120) learn.tools.set(t.name, { description: t.description, input_schema: t.inputSchema });
        const decided = { at: stepsDone.length, catalogue: offered.map((t) => t.name) };
        try {
          next = await within(signal, () => reasoner.nextStep({ ...base, tools: offered.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })), steps: sent, remaining: stepLimit - i }, signal));
        } catch (e) {
          // The middleware refused the model's proposed call (arguments that miss the tool's schema, a tool outside the
          // catalogue, a malformed decision). Nothing ran: give the model the refusal as this step's result so it can
          // correct itself, a few times per turn, instead of ending the whole answer.
          const code = (e as { detail?: { code?: string } })?.detail?.code;
          if (signal.aborted || (e as { kind?: string })?.kind !== "rejected" || !code || !REPAIRABLE.has(code) || repairs >= MAX_REPAIRS) throw e;
          repairs++; steps++;
          const tool = String(((e as { detail?: { body?: { tool?: unknown } } }).detail?.body?.tool) ?? "kuber_find_tools").slice(0, 64);
          learn.decisions.push({ ...decided, decision: { action: "tool", tool, args: {} }, refused: code });
          stepsDone.push({ tool, args: {}, ok: false, refused: true, output: `Not run: ${errText(e).replace(/^agent middleware \d+ \w+: /, "")}. Call it again with arguments that match its input schema, or choose another step.` });
          emit({ kind: "phase", text: "Correcting a tool call the model got wrong", step: i + 1 });
          continue;
        }
        if (next.model && manifest.steps.length) manifest.steps[manifest.steps.length - 1]!.model = next.model.slice(0, 120);
        learn.decisions.push({ ...decided, decision: next.action === "tool" ? { action: "tool", tool: next.tool, args: next.args ?? {} } : next.action === "tools" ? { action: "tools", calls: next.calls.map((c) => ({ tool: c.tool, args: c.args ?? {} })) } : { action: "final" } });
        signal.throwIfAborted();
        steps++;
        if (govOn) tb.spend(next.usage);
        // A background task runs for many steps: only refusals in a row end its segment, not a few spread over good work.
        if (budget !== "chat") repairs = 0;
        if (next.action === "final" && administration && !stepsDone.length) {
          const tool=tools.find(t=>t.name==="kuber_dev_runtime");const result=await this.call(turn,agentWho,person,tool,"kuber_dev_runtime",{});stepsDone.push({tool:"kuber_dev_runtime",args:{},output:cutOutput(result.text,OUTPUT_CHARS),ok:result.ok});
          signal.throwIfAborted();
          if (!result.ok) { stopped = "tool_error"; break; }
          continue;
        }
        // AGT-37: before a planned task may finish, its own plan must agree. Steps left pending go back to the agent once or
        // twice (do them, or mark what its work already covered), so a finished answer is not failed later for bookkeeping.
        if (next.action === "final" && budget !== "chat" && next.status !== "blocked" && turn.plan && finishChecks < FINISH_CHECKS) {
          const open = turn.plan.steps.map((st, k) => ({ st, k })).filter(({ st }) => st.status !== "done" && st.status !== "skipped");
          if (open.length) {
            finishChecks++;
            stepsDone.push({ tool: "kuber_finish_check", args: {}, ok: false, output: `Not finished yet. Your plan still has ${open.length} step${open.length === 1 ? "" : "s"} not done: ${open.map(({ st, k }) => `${k + 1}. ${st.title} (${st.status.replace("_", " ")})`).join("; ")}. `
              + `Do what remains now. Where your earlier tool results already cover a step, mark it done (or skipped, with the reason) with kuber_update_plan. Then give the complete final answer, covering everything the person asked for.${next.draft ? `\n\nYour draft answer was:\n${next.draft.slice(0, 4000)}` : ""}` });
            emit({ kind: "phase", text: `Plan not finished (${open.length} step${open.length === 1 ? "" : "s"} open); continuing`, step: i + 1 });
            continue;
          }
        }
        if (next.action === "final") { draft = next.draft;completion=next.status;emit({ kind: "phase", text: next.status === "blocked" ? "Agent reports it is blocked" : "Agent finished its steps", step: i + 1 });break; }
        if (next.action === "tools") {
          // AGT-27: independent reads run at once. Anything that is not a plain read (plans, questions, hand-offs,
          // sandbox commands, writes) is not run in a batch: the model calls it on its own.
          const calls = next.calls.slice(0, PARALLEL_MAX);
          const notRead = calls.filter((c) => { const t = tools.find((x) => x.name === c.tool); return !t || RUNTIME_TOOLS.has(c.tool) || this.reversibility(c.tool, t) !== "none"; });
          if (calls.length < 2 || notRead.length) {
            stepsDone.push({ tool: calls[0]?.tool ?? "kuber_find_tools", args: { parallel: calls.map((c) => c.tool) }, ok: false,
              output: `Not run: several calls in one step are for 2 to ${PARALLEL_MAX} independent reads only${notRead.length ? `; ${notRead.map((c) => c.tool).join(", ")} must be called on its own` : ""}. Nothing ran.` });
            if (budget === "chat" && ++repairs > MAX_REPAIRS) { stopped = "tool_error"; break; }
            continue;
          }
          emit({ kind: "phase", text: `Reading ${calls.length} sources at once`, step: i + 1 });
          const results = await this.callAll(turn, calls.map((c) => (sub) => this.call(sub, agentWho, person, tools.find((t) => t.name === c.tool), c.tool, c.args ?? {})));
          signal.throwIfAborted();
          results.forEach((res, k) => stepsDone.push({ tool: calls[k]!.tool, args: calls[k]!.args ?? {}, output: cutOutput(res.text, OUTPUT_CHARS), ok: res.ok }));
          results.forEach((res, k) => { if (!res.ok) noteRepeat(calls[k]!.tool, calls[k]!.args ?? {}); });
          const refused = results.find((r) => !r.ok && r.text.startsWith("Refused:"));
          if (refused) refusal = refused.text.split("\n")[0]!.slice(0, 240);
          if (refused || (budget === "chat" && results.some((r) => !r.ok) && ++repairs > MAX_REPAIRS)) { stopped = "tool_error"; break; }
          continue;
        }
        const res = await this.call(turn, agentWho, person, tools.find((t) => t.name === next.tool), next.tool, next.args ?? {});
        signal.throwIfAborted();
        stepsDone.push({ tool: next.tool, args: next.args ?? {}, output: cutOutput(res.text, OUTPUT_CHARS), ok: res.ok });
        if (res.ok && (turn.asked || turn.spawned)) { stopped = "waiting"; break; }
        // A refused tool call ends the segment: the refusal is final for this task. Any other failure (bad arguments, a
        // failed read) goes back to the model as this step's result so it can correct itself, a bounded number of times.
        if (!res.ok && (res.text.startsWith("Refused:") || (budget === "chat" && ++repairs > MAX_REPAIRS))) { stopped = "tool_error"; if (res.text.startsWith("Refused:")) refusal = res.text.split("\n")[0]!.slice(0, 240); break; }
        if (!res.ok) noteRepeat(next.tool, next.args ?? {});
        if (govOn && noNewEvidence(stepsDone)) { stepsDone.push({ tool: "kuber_strategy", args: {}, ok: false, output: NO_NEW_EVIDENCE_NOTE }); emit({ kind: "phase", text: "Same result twice; answering from what it has or trying another step" }); }
      }
      if (draft === undefined && !stopped) { stopped = "step_limit"; emit({ kind: "phase", text: budget === "chat" ? `Step limit reached (${stepLimit} steps)` : "Saving progress; the task continues in a fresh segment" }); }
      learn.stopped = stopped ?? null;
    } catch (e) {
      learn.stopped = signal.aborted ? "timeout" : "model_error";
      // AGT-37: the model could not take a single step. When the built-in rules answer this goal from the books, answer
      // with them (saying why) instead of stopping; the agent's work is not lost to an outage.
      const modelCode = (e as { detail?: { code?: string } })?.detail?.code ?? "";
      const why = modelCode === "budget_exhausted" ? "this workspace's daily model token allowance is used up (it resets at 00:00 UTC)"
        : modelCode === "provider_billing_unavailable" ? "the model provider reports a billing or credit limit problem" : `the model did not answer (${errText(e).slice(0, 120)})`;
      const onlySeeded = seeded > 0 && stepsDone.length === seeded;
      if (!signal.aborted && !resume && (onlySeeded || (!turn.results.length && !stepsDone.some((st) => !RUNTIME_TOOLS.has(st.tool)))) && (routedByRules.kind === "read" || routedByRules.kind === "op") && !halted) {
        emit({ kind: "phase", text: "The model is unavailable; answering from the books with the built-in rules" });
        engine = "rules";
        // The rules' reads already ran as the seeded steps: answer from them. Running them again printed the answer twice.
        const ruled = await this.withRules(routedByRules, who, agentWho, turn, rulesDone, onlySeeded && stepsDone.every((st) => st.ok));
        return { ...ruled, reply: `${ruled.reply}\n\n(Answered from the books by Q-Kuber's built-in rules because ${why}.)` };
      }
      let needs = needsPerson(e);
      // ACTG WP5: a failure that does not clear on its own (a reply cut off at its limit, a request too large, a refused
      // decision past its repairs) gets one fresh segment. The same failure again with nothing new ends the task
      // (NO_PROGRESS) instead of spending a segment per stall round.
      let seenFailure: Pick<TaskProgress, "failedSignatures"> | undefined;
      if (!needs && !signal.aborted && !transientModelFailure(e) && actgFlag("KUBER_ACTG_NO_PROGRESS")) {
        const prior = resume?.checkpoint.progress, reason = modelCode || (e as { kind?: string })?.kind || "error";
        const sig = failureSignature(text, evidenceKey(progressOf(stepsDone, turn.plan, prior).done, bookVersion), [{ ruleId: "model_failure", reasonCode: reason }]);
        if (prior?.failedSignatures?.includes(sig)) needs = `the model failed the same way again (${reason}) with nothing new since the last segment, so the task stops here. ${MODEL_FAILURE_HELP[reason] ?? "Narrow the request or split it into smaller tasks, then continue it"}`;
        else seenFailure = { failedSignatures: [...(prior?.failedSignatures ?? []), sig].slice(-SIGNATURES_MAX) };
      }
      // The finance help list is no answer to a development request: say what failed and that the work keeps its place.
      // A task that stops for a person keeps its work: Retry goes on from here (the messages below promise that).
      const saved = () => needs && budget !== "chat" && !turn.effectUncertain && stepsDone.length ? { saved: continuation(needs.slice(0, 400)).checkpoint } : {};
      const fallback = () => administration ? "Development work needs the model; nothing was changed, and the task can go on from where it stopped once the model answers." : this.grounded(turn) || helpText("Here is what I can answer from rules:");
      if (!signal.aborted && modelCode === "budget_exhausted") return finish(`I can't reason about this right now: ${why}. ${fallback()}`, "error", { ...(administration ? {} : { suggestions: HELP }), ...(needs ? { needs } : {}), ...saved() });
      if (!signal.aborted && (e as {detail?:{code?:string}})?.detail?.code==='provider_billing_unavailable')return finish(administration ? "The model provider reports a billing or credit limit problem (for Anthropic: the credit balance is too low). Development work needs the model, so nothing was changed; top up the provider account in its billing settings and ask again, and the task goes on from where it stopped." : "The model provider reports a billing or credit limit problem. Open-ended finance reasoning is unavailable until its billing is resolved. Deterministic accounting and local administration remain available.","error", needs ? { needs, ...saved() } : {});
      // AGT-37: any other failure of a background task continues in a fresh segment with a new approach; only a failure a
      // person must fix stops it, and then it says what they need to do.
      if (!signal.aborted) return finish(`The reasoning service failed (${errText(e)}). ${fallback()}`, "error", { ...(administration ? {} : { suggestions: HELP }),
        ...(needs ? { needs, ...saved() } : budget !== "chat" && !turn.effectUncertain ? { continuation: continuation(transientModelFailure(e) ? `the model did not answer after ${TRANSIENT_TRIES} tries (${errText(e).slice(0, 160)})` : `the reasoning service failed (${errText(e).slice(0, 160)})`, seenFailure) } : {}) });
      if (!timeout.aborted && !turn.effectUncertain) return finish("The turn was cancelled.", "error");
      stopped = "timeout";
      emit({ kind: "phase", text: "Time limit reached" });
    }
    if (stopped === "waiting" && turn.spawned) {
      const sp = turn.spawned;
      const q: Question = { question: `Waiting for ${sp.subtasks.length} subtasks: ${sp.subtasks.map((t) => t.title).join("; ")}`.slice(0, 600), why: sp.reason.slice(0, 400) };
      const checkpoint: Checkpoint = { version: 1, mode: administration ? "administration" : "finance", steps: checkpointSteps(stepsDone, profile), ...(turn.plan ? { plan: turn.plan } : {}),
        question: q, bookVersion, mandateHash: mandate.hash, ...budgetState };
      return finish(`Split into ${sp.subtasks.length} subtasks that run in parallel:\n${sp.subtasks.map((t, i) => `${i + 1}. ${t.title} (locks ${t.resources.join(", ")})`).join("\n")}\n\nThis task continues when they finish.`,
        "answered", { waitingFor: q, checkpoint, spawn: sp.subtasks });
    }
    if (stopped === "waiting" && turn.asked) {
      const q = turn.asked;
      const checkpoint: Checkpoint = { version: 1, mode: administration ? "administration" : "finance", steps: checkpointSteps(stepsDone, profile), ...(turn.plan ? { plan: turn.plan } : {}),
        question: q, bookVersion, mandateHash: mandate.hash, ...budgetState };
      const ask = `${q.question}${q.why ? `\n\nWhy I need this: ${q.why}` : ""}${q.options?.length ? `\n\nOptions: ${q.options.join(" · ")}` : ""}`;
      return finish(ask, "answered", { waitingFor: q, checkpoint });
    }
    // The budget card and the answer No are written here, without a model call. The card is an ordinary task question
    // (waiting, with option buttons), so the web and iPhone apps show it as they show any other.
    if (stopped === "token_budget" || stopped === "token_declined") {
      const planned = turn.plan?.steps ?? [];
      const list = (title: string, items: string[]) => items.length ? `\n\n${title}:\n${items.map((x) => `- ${x}`).join("\n")}` : "";
      const tools = [...new Set(stepsDone.filter((st) => st.ok && !RUNTIME_TOOLS.has(st.tool)).map((st) => st.tool))];
      const done = planned.filter((st) => st.status === "done").map((st) => st.title);
      const left = planned.filter((st) => st.status !== "done" && st.status !== "skipped").map((st) => st.title);
      const sofar = list("Done", done.length ? done : tools.length ? [`Tool calls that succeeded: ${tools.join(", ")}`] : [])
        + list("Remaining", left.length ? left : ["The goal is not yet confirmed complete"]);
      if (stopped === "token_declined") {
        const needs = "you answered No to using more tokens on this task. Choose Retry if you want it to go on";
        return finish(`Stopped here, as you chose.${sofar}\n\nNothing was discarded: project files and this task's thread are kept.`, "answered",
          { needs, saved: continuation(needs).checkpoint });
      }
      const q: Question = { question: `This task has used ${spent} fresh tokens and reached its budget of ${granted!.allowed}. Continue?`,
        why: `Yes: ${tokenBudget} more, then I ask again. No: stop here and keep the work. Auto: finish without asking again.`,
        options: ["Yes", "No", "Auto"] };
      const checkpoint: Checkpoint = { ...continuation(q.question).checkpoint, question: q, tokenBudget: { ...granted!, asked: true } };
      return finish(`${q.question}\n\n${q.why}${sofar}`, "answered", { waitingFor: q, checkpoint });
    }
    let reply = "";
    if (stopped === "stopped") reply = `${this.grounded(turn) || "Nothing was finished before you stopped the task."}\n\nStopped at your request after step ${steps}. Nothing after that step ran.`;
    else if (turn.effectUncertain) reply = `${this.grounded(turn) || "The turn stopped while a tool was running."}\n\nCheck the last action before starting new work.`;
    else if (stopped === "timeout") reply = `${this.grounded(turn) || "I ran out of time before finding an answer."}${turn.results.length ? (administration ? "\n\nI ran out of time before finishing; the steps above are what was done so far." : "\n\nI ran out of time before finishing; this is what the books showed so far.") : ""}`;
    else if (stopped === "tool_error") reply = `${this.grounded(turn) || "I couldn't complete that request."}\n\nA required tool step failed or was refused, so I stopped without composing a complete answer.`;
    else {
      emit({ kind: "phase", text: "Writing the answer" });
      // Development answers are the loop's own draft (paths, code, test results). The compose step is the finance
      // writer (facts / inferences / opinions about the books, two to five sentences) and garbled them (DL1, 19 Nov 2026).
      if (administration && draft?.trim() && !stopped) reply = draft.trim();
      else try { reply = (await within(signal, () => reasoner.compose({ ...base, steps: stepsDone, ...(draft !== undefined ? { draft } : {}), ...(stopped ? { stopped } : {}) }, signal))).reply?.trim() || draft || ""; }
      // A compose cut off by the time limit is a timeout of the turn: recorded as its stop reason so the person is offered the background run (DL2).
      catch (e) { if (signal.aborted) { stopped = "timeout"; learn.stopped = "timeout"; } reply = this.grounded(turn) || `I couldn't compose an answer (${errText(e)}).`; }
      if (!reply) reply = this.grounded(turn) || "I couldn't find an answer in the books for that.";
    }
    if(administration && stopped === "step_limit")reply += "\n\nWork is incomplete: the tool-step limit was reached. Project files are retained for continuation.";
    else if (stopped === "step_limit" && budget === "chat") reply += `\n\nWork is incomplete: ${tripped ? tripText(tripped, tb.limits) : `this answer used its ${stepLimit} steps`}. Run it as a task to let the agent keep going.`;
    // GEN-01: every figure must trace to a tool output; otherwise show only what the tools returned.
    emit({ kind: "phase", text: "Checking figures against the books" });
    grounding = gov.checkGrounding(reply, turn.outputs);
    let outcome: TurnRecord["outcome"] = stopped && stopped !== "stopped" ? "error" : "answered";
    // 19 Nov 2026: a draft whose figures the books do not show goes back to the model once, with the figures named, before
    // it is replaced by the tools' own summary. The figure check stays authoritative: the rewrite is checked again.
    const firstUngrounded = grounding.ungrounded;
    let revisedFigures = false;
    if (!grounding.ok && !signal.aborted && reply) {
      rejectedDraft = reply;
      emit({ kind: "phase", text: "Restating figures exactly as the books show them" });
      const note = `\n\n(Q-Kuber's figure check: these figures in your previous answer are not in the tool outputs: ${grounding.ungrounded.slice(0, 12).join("; ")}. `
        + "Rewrite the answer stating every amount and percentage exactly as a tool output gives it: no rounding, no lakh or crore conversions, no totals of more than two figures and no percentages the tools do not state. Keep everything else.)";
      try {
        const again = (await within(signal, () => reasoner.compose({ ...base, question: base.question + note, steps: stepsDone, draft: reply, phase: "recompose" }, signal))).reply?.trim() ?? "";
        const g = again ? gov.checkGrounding(again, turn.outputs) : grounding;
        revisedFigures = !!again && g.ok;
        if (revisedFigures) { reply = again; grounding = g; }
      } catch { /* the summary below stands */ }
    }
    tlog.log({ kind: "grounding", ok: grounding.ok, ungrounded: firstUngrounded.length, revised: revisedFigures });
    if (!grounding.ok) {
      const summary = this.grounded(turn);
      reply = summary ? `${summary}\n\n${UNVERIFIED}` : `I couldn't verify the figures in that answer against your books, so I won't state them. Ask for a specific report, for example "Profit and loss this year".`;
      outcome = summary && !stopped && !turn.effectUncertain ? "answered" : "error";
    }
    // Context integrity: no memory claims, no partial result presented as a total, partial views and acting policies named.
    const post = this.contextChecks(reply, turn, text, "model");
    if (post.partialTotals.length) grounding = { ok: false, ungrounded: [...grounding.ungrounded, ...post.partialTotals.map((x) => `${x} (partial total)`)], partialTotals: post.partialTotals };
    if (stopped === "stopped") return finish(post.reply, outcome, { stoppedByUser: true });
    // AGT-18: a queued task or job is checked before it may be called complete. A chat answer is not.
    if (budget !== "chat" && outcome === "answered" && !stopped && !turn.effectUncertain) {
      const checkTools = () => visibleTools().filter((t) => t.readOnly && !RUNTIME_TOOLS.has(t.name) && t.name !== "kuber_find_tools");
      let answer = post.reply, check: CheckResult;
      // ACTG WP3: what the check can look at (the books and every successful call and plan step), and the earlier rounds' failures.
      const earlier = resume?.checkpoint.progress, watch = actgFlag("KUBER_ACTG_NO_PROGRESS");
      const evidence = () => evidenceKey(progressOf(stepsDone, turn.plan, earlier).done, bookVersion);
      for (let round = 0; ; round++) {
        emit({ kind: "phase", text: round ? "Checking the revised result independently" : "Checking the result independently" });
        const ev = evidence();
        check = await this.check(turn, { who, person, agentWho, gov, reasoner, vars, context, goal: text, reply: answer, completion, groundingOk: grounding.ok, manifest, tools: checkTools(), signal: opts.signal,
          ...(round === 0 && watch && earlier?.lastCheck ? { memo: earlier.lastCheck, evidence: ev } : {}) });
        // A check failing exactly as an earlier round's did, with nothing new to look at, ends the task now (NO_PROGRESS).
        if (round === 0 && watch && check.verdict === "fail" && earlier?.failedSignatures?.includes(failureSignature(text, ev, check.outcomes ?? []))) check = noProgress(check);
        emit({ kind: "check", check });
        // ACTG WP2: only a finding the agent can act on goes back to it; data it cannot get ends the task for a person.
        if (!retryable(check) || round >= CHECK_REVISIONS || signal.aborted || opts.stopRequested?.()) break;
        // A failed check goes back to the agent with the findings: it may finish its plan, read what is missing and
        // rewrite the answer, within a few steps. Only a revision that still fails reaches the person as blocked.
        const revised = await this.revise(turn, { reasoner, base, signal, steps: stepsDone, tools: visibleTools(), agentWho, person, answer, findings: check.findings, emit, toolsById: tools, profile });
        if (!revised) break;
        const g = gov.checkGrounding(revised.reply, turn.outputs);
        if (!g.ok) break;
        grounding = g; completion = revised.completion ?? completion;
        answer = this.contextChecks(revised.reply, turn, text, "model").reply;
      }
      const limits = check.limitations?.length ? `\n\nWhat this does not cover:\n${check.limitations.map((l) => `- ${l}`).join("\n")}` : "";
      const reply = check.verdict === "fail" ? `${answer}${limits}\n\nThe independent check did not pass:\n${check.findings.map((f) => `- ${f}`).join("\n")}` : `${answer}${limits}`;
      // AGT-37: a result that still fails its check after revision is not the end: the task continues with the findings
      // as its next problem to solve (the Orchestrator stops it for a person only when it stops making progress).
      // 19 Nov 2026: the segment's time slice running out during the check or its revision is not a reason to stop (a
      // supervised C1 run was left "blocked" that way); only a person's stop is. The next segment starts from the findings.
      if (retryable(check) && !opts.signal?.aborted && !opts.stopRequested?.()) {
        // ACTG WP3: the next round carries this failure's signature and the model's verdict on what it saw.
        const ev = evidence(), all = check.outcomes ?? [], rules = all.filter((o) => o.ruleId !== "model_check");
        const memo: CheckMemo | undefined = check.by === "rules+model" ? { evidence: ev, rules: rulesKey(rules), verdict: check.verdict, findings: all.filter((o) => o.ruleId === "model_check").map((o) => o.text) } : undefined;
        const seen = { failedSignatures: [...(earlier?.failedSignatures ?? []), failureSignature(text, ev, all)].slice(-SIGNATURES_MAX), ...(memo ? { lastCheck: memo } : {}) };
        return finish(reply, outcome, { check, continuation: continuation(`the independent check did not pass: ${check.findings.slice(0, 4).join(" ").slice(0, 600)}`, watch ? seen : undefined) });
      }
      return finish(reply, outcome, { check });
    }
    if (refusal) return finish(post.reply, outcome, { needs: `a step was refused: ${refusal.replace(/^Refused:\s*/, "")}. Grant the permission it needs, or change the request` });
    if (budget !== "chat" && !turn.effectUncertain && (stopped === "step_limit" || stopped === "timeout" || stopped === "tool_error"))
      return finish(post.reply, outcome, { continuation: continuation(stopped === "step_limit" ? "its segment of work was saved (a fresh segment picks it up)" : stopped === "timeout" ? "its segment reached its time slice (a fresh segment picks it up)" : "a tool step failed") });
    return finish(post.reply, outcome);
  }

  /**
   * One revision round after a failed check (AGT-18): the findings go to the agent as a step result, it may take a
   * few more steps (update its plan, read what is missing) and then a fresh answer is composed. Null when the
   * agent could not produce one; the caller then reports the original check.
   */
  private async revise(turn: TurnState, c: { reasoner: Reasoner; base: Omit<NextStepRequest, "tools" | "steps" | "remaining">; signal: AbortSignal; steps: ReasonerStep[]; tools: ToolSpec[];
    agentWho: Who; person: string; answer: string; findings: string[]; emit: ProgressListener; toolsById: ToolSpec[]; profile: ContextProfile }): Promise<{ reply: string; completion?: "complete" | "blocked" } | null> {
    c.emit({ kind: "phase", text: "Revising the answer from the check's findings" });
    c.steps.push({ tool: "kuber_check_findings", args: {}, ok: true, output: `Your answer was checked independently and did not pass:\n${c.findings.map((f) => `- ${f}`).join("\n")}\n\n`
      + `Your answer was:\n${c.answer.slice(0, 8000)}\n\nFix every point: mark finished plan steps done with kuber_update_plan, read anything missing, then give the final answer in full.` });
    let draft: string | undefined, completion: "complete" | "blocked" | undefined;
    try {
      for (let k = 0; k < REVISION_STEPS; k++) {
        const next = await within(c.signal, () => c.reasoner.nextStep({ ...c.base, tools: c.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })), steps: compactSteps(c.steps, c.profile.steps, c.profile.chars, c.profile.size), remaining: REVISION_STEPS - k, phase: "revise" } as NextStepRequest, c.signal));
        if (next.action === "final") { draft = next.draft; completion = next.status; break; }
        const calls = next.action === "tools" ? next.calls : [{ tool: next.tool, args: next.args }];
        for (const call of calls) {
          const t = c.toolsById.find((x) => x.name === call.tool);
          // Revision is for finishing and reading: nothing that writes or prepares a change runs here.
          if (!t || (!RUNTIME_TOOLS.has(call.tool) && this.reversibility(call.tool, t) !== "none") || (RUNTIME_TOOLS.has(call.tool) && call.tool !== "kuber_update_plan")) {
            c.steps.push({ tool: call.tool, args: call.args ?? {}, ok: false, output: "Not run: while revising after a check, only reads and kuber_update_plan are allowed." }); continue;
          }
          const res = await this.call(turn, c.agentWho, c.person, t, call.tool, call.args ?? {});
          c.steps.push({ tool: call.tool, args: call.args ?? {}, output: cutOutput(res.text, OUTPUT_CHARS), ok: res.ok });
        }
      }
      const reply = (await within(c.signal, () => c.reasoner.compose({ ...c.base, steps: c.steps, ...(draft !== undefined ? { draft } : {}), phase: "revise" } as ComposeRequest, c.signal))).reply?.trim() || draft || "";
      return reply ? { reply, ...(completion ? { completion } : {}) } : null;
    } catch { return null; }
  }

  /** The checker pass (AGT-18): rule checks, then an independent read-only model segment under the checker prompt. */
  private async check(turn: TurnState, c: { who: Who; person: string; agentWho: Who; gov: CoreGovernance; reasoner: Reasoner; vars: { today: string; tenant: string; book: string; mandate: string }; context: string; goal: string; reply: string;
    completion?: "complete" | "blocked"; groundingOk: boolean; tools: ToolSpec[]; signal?: AbortSignal; manifest?: ContextManifest; memo?: CheckMemo; evidence?: string }): Promise<CheckResult> {
    // ACTG WP2: every finding is typed (agent/checker.ts CheckOutcome); `findings` keeps the text, in the same order.
    const typed: CheckOutcome[] = ruleOutcomes(await ruleChecks(this.cell, c.who.tenant, { plan: turn.plan, cards: turn.cards, completion: c.completion, groundingOk: c.groundingOk }).catch((e) => [`The rule checks could not run: ${errText(e)}`]));
    // AGT-24: the finance done-checks of the task's class (reconciliation, close), computed from the books.
    const calls = [...(turn.prior ?? []), ...(turn.calls ?? [])];
    const finance = await financeFindings(this.cell, c.who, { goal: c.goal, trace: calls, cards: turn.cards, today: c.vars.today })
      .catch((e) => ({ outcomes: [outcome("SYSTEM_ERROR", "finance_checks", "CHECK_FAILED", false, `The finance checks could not run: ${errText(e)}`)], limitations: [] as string[] }));
    typed.push(...finance.outcomes);
    typed.push(...developmentChecks(c.goal, calls).map((f) => outcome("EVIDENCE_MISSING", "development.propose", "NOT_PROPOSED", true, f)));
    // Review finding 5.2: a proposal's own result decides a development task, not the model's reading of the reply.
    const proposals = turn.results.filter((r) => r.tool === "kuber_propose_change" && !r.result.isError).map((r) => (r.result.data ?? {}) as { test?: string; gateOk?: boolean });
    const devGate = developmentGate(c.goal, proposals);
    typed.push(...devGate.findings.map((f) => outcome("COMPUTATION_ERROR", "development.gate", "GATE_NOT_GREEN", true, f)));
    const found = turn.results.filter((r) => r.tool === "kuber_find_script" && !r.result.isError)
      .map((r) => (r.result.data as { key?: string; savedVersion?: number } | undefined)).filter((d) => d?.key && d.savedVersion).map((d) => d!.key!);
    typed.push(...scriptChecks(calls, found).map((f) => outcome("EVIDENCE_MISSING", "skill_runtime.save", "SCRIPT_NOT_SAVED", true, f)));
    const findings = typed.map((o) => o.text);
    const extra = { outcomes: typed, ...(finance.limitations.length ? { limitations: finance.limitations } : {}) };
    // ACTG WP3: nothing the model check could look at has changed since its last verdict (same books, calls and rule findings): reuse it.
    if (c.memo && c.evidence && c.memo.evidence === c.evidence && c.memo.rules === rulesKey(typed)) {
      const model = c.memo.findings.map((f) => outcome("JUDGEMENT_REQUIRED", "model_check", "MODEL_FINDING", true, f));
      if (devGate.green) return { verdict: findings.length ? "fail" : "pass", by: "rules+model", findings, ...extra, outcomes: typed, ...reviewerNotes(extra.limitations, c.memo.findings),
        note: "The proposed change passed its tests and the system gate; the model check's findings are notes for the person who releases it." };
      return { verdict: c.memo.verdict === "fail" || findings.length ? "fail" : "pass", by: "rules+model", findings: [...findings, ...c.memo.findings], ...extra, outcomes: [...typed, ...model],
        note: "The model check was not repeated: the books, the calls made and the rule findings are the same as at its last verdict." };
    }
    let system: ReasonerPrompt;
    try { system = c.gov.renderPrompt?.("copilot.checker", c.vars) ?? (() => { throw new Error("no prompt renderer"); })(); }
    catch { return { verdict: findings.length ? "fail" : "pass", by: "rules", findings, ...extra, note: "The checker prompt is not approved for use, so only the rule checks ran." }; }
    const signal = AbortSignal.any([AbortSignal.timeout(60_000), ...(c.signal ? [c.signal] : [])]);
    const checking = newTurn(c.goal, signal);
    const steps: ReasonerStep[] = [];
    const question = checkerBrief(c.goal, turn.plan, c.reply, [...(turn.prior ?? []), ...turn.trace], turn.cards);
    try {
      for (let i = 0; i < CHECKER_STEPS; i++) {
        const tier = chooseTier(this.tiers, "check");
        const next = await within(signal, () => c.reasoner.nextStep({ turnId: `${randomUUID()}`, system, question, history: [], context: c.vars, mandate: c.context, tier,
          tools: c.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })), steps, remaining: CHECKER_STEPS - i, phase: "check",
          ...(actgFlag("KUBER_ACTG_CHECKER_PROMPT") ? { checkerPrompt: true } : {}) }, signal));
        if (c.manifest) c.manifest.check = { tier, ...(next.model ? { model: next.model.slice(0, 120) } : {}), steps: i + 1, ...(next.prompt ? { prompt: next.prompt } : {}) };
        if (next.action === "final") {
          const verdict = parseVerdict(next.draft ?? "");
          turn.tools.push(...checking.tools);
          if (!verdict) return { verdict: findings.length ? "fail" : "pass", by: "rules", findings, ...extra, note: "The model check did not give a verdict." };
          if (devGate.green) return { verdict: findings.length ? "fail" : "pass", by: "rules+model", findings, ...extra, outcomes: typed, ...reviewerNotes(extra.limitations, verdict.findings),
            note: "The proposed change passed its tests and the system gate; the model check's findings are notes for the person who releases it." };
          const model = verdict.findings.map((f) => outcome("JUDGEMENT_REQUIRED", "model_check", "MODEL_FINDING", true, f));
          return { verdict: verdict.verdict === "fail" || findings.length ? "fail" : "pass", by: "rules+model", findings: [...findings, ...verdict.findings], ...extra, outcomes: [...typed, ...model] };
        }
        // The checker's tools are all reads, so a parallel decision runs at once (AGT-27).
        const calls = next.action === "tools" ? next.calls.slice(0, PARALLEL_MAX) : [{ tool: next.tool, args: next.args }];
        const results = await this.callAll(checking, calls.map((call) => (sub) => { const tool = c.tools.find((t) => t.name === call.tool);
          return tool ? this.call(sub, c.agentWho, c.person, tool, call.tool, call.args ?? {}) : Promise.resolve({ ok: false, text: `Refused: ${call.tool} is not a checker tool (read-only tools only).` }); }));
        results.forEach((res, k) => steps.push({ tool: calls[k]!.tool, args: calls[k]!.args ?? {}, output: cutOutput(res.text, OUTPUT_CHARS), ok: res.ok }));
      }
      turn.tools.push(...checking.tools);
      return { verdict: findings.length ? "fail" : "pass", by: "rules", findings, ...extra, note: `The model check used its ${CHECKER_STEPS} steps without a verdict.` };
    } catch (e) {
      turn.tools.push(...checking.tools);
      return { verdict: findings.length ? "fail" : "pass", by: "rules", findings, ...extra, note: `The model check could not finish (${errText(e)}).` };
    }
  }

  /** A reply built only from tool summaries (figures exactly as the tools returned them), with any partial view named. */
  private grounded(turn: TurnState): string {
    const lines = [...new Set(turn.results.filter((r) => !r.result.isError).map((r) => r.result.summary ?? r.result.text.split("\n").slice(0, 2).join(" ")))];
    return lines.length ? [...lines, ...this.fragmentNotes(turn)].join("\n") : "";
  }

  /** The sentences naming every partial result this turn used ("Showing 6 of 14 accounts ..."). */
  private fragmentNotes(turn: TurnState): string[] {
    return [...new Set(turn.results.filter((r) => !r.result.isError && r.result.completenessNote).map((r) => r.result.completenessNote!))];
  }

  /**
   * Context integrity on a drafted reply (both paths):
   *   uncaptured   a model reply that claims to remember a rule is replaced (rules become proposals);
   *   fragment     a figure presented as a total that only a partial result grounds is refused, and
   *                every partial result used is named in the reply;
   *   competing    a figure the person asserts that the books do not show is called out;
   *   unretrieved  the policies and checks that block or hold a plan are cited.
   */
  private contextChecks(draft: string, turn: TurnState, question: string, path: "rules" | "model"): { reply: string; partialTotals: string[] } {
    let reply = draft;
    const proposals = turn.cards.some((c) => c.op === "propose_rule" || c.op === "propose_policy_change");
    if (path === "model" && MEMORY_CLAIM.test(reply) && !proposals && !turn.remembered) {
      const summary = this.grounded(turn);
      reply = summary ? `${summary}\n\n${NO_MEMORY}` : NO_MEMORY;
    }
    const frag = checkCompleteness(reply, turn.results.filter((r) => !r.result.isError).map((r) => ({ text: r.result.text, completeness: r.result.completeness, scopeTotals: r.result.scopeTotals })));
    if (!frag.ok) { const summary = this.grounded(turn); reply = summary ? `${summary}\n\n${PARTIAL_TOTAL}` : PARTIAL_TOTAL; }
    const low = reply.toLowerCase();
    const notes = this.fragmentNotes(turn).filter((n) => !low.includes(n.toLowerCase().split(" (")[0]!.split(";")[0]!));
    if (notes.length) reply = `${reply}\n${notes.join("\n")}`;
    const writes = turn.cards.filter((c) => c.kind === "write");
    const cite = policyCitation(writes);
    if (cite && ((cite.match(POLICY_ID) ?? []).some((id) => !reply.includes(id)) || (writes.some((w) => w.blocked) && !reply.includes("Blocked by")))) reply = `${reply} ${cite}`;
    // A figure the person states ("my cash is 6 lakh, right?") is a claim, not evidence: say when the books show otherwise.
    if (ASKING.test(question.trim()) && turn.results.some((r) => !r.result.isError)) {
      const vals = toolValues(turn.outputs);
      const claimed = extractFigures(question).filter((f) => f.kind === "money" && !vals.money.has(f.value));
      if (claimed.length && !reply.includes(ASSERTED)) reply = `${reply}\n${ASSERTED}`;
    }
    return { reply, partialTotals: frag.partialTotals };
  }

  /** A plan named in the conversation: looked up in this book and simulated again against the current books (never trusted from history). */
  private async fromHistoryPlan(planId: string, who: Who, agentWho: Who, turn: TurnState,
                                done: (reply: string, outcome: TurnRecord["outcome"], extra?: { suggestions?: string[] }) => Promise<CopilotReply>): Promise<CopilotReply> {
    let p: Plan | null = null;
    try { await readGuard(this.cell, agentWho, "kuber_plans"); p = await this.cell.ops.get(who.tenant, planId); } catch { p = null; }
    if (!p || p.bookId !== who.book) return done(PLAN_NOT_FOUND, "answered");
    if (p.status === "committed" || p.status === "discarded") return done(`The plan mentioned earlier is already ${p.status}, so there is nothing to approve. What would you like me to simulate against the current books?`, "answered");
    if (!p.input) return done("The plan mentioned earlier was made before Q-Kuber kept plan inputs, so I can't simulate it again from the conversation. What would you like me to simulate against the current books?", "answered");
    const cur = await this.cell.gl.state(who.tenant, who.book);
    const changed = p.status === "stale" || p.basisVersion === undefined || p.basisVersion !== cur.version;
    const name = `kuber_${p.op}`;
    const res = await this.call(turn, agentWho, who.principal, kuberTools(this.cell, agentWho, this.clock).find((t) => t.name === name), name, p.input);
    if (!res.ok) return done(`I couldn't simulate the plan mentioned earlier again: ${"reason" in res ? res.reason : res.text}`, "answered");
    const lead = changed ? "The books changed since the plan mentioned earlier was simulated, so I simulated it again against the current books instead of relying on the conversation."
      : "I simulated the plan mentioned earlier again against the current books instead of relying on the conversation.";
    const writes = turn.cards.filter((c) => c.kind === "write");
    return done(`${lead} ${writes.some((c) => c.blocked) ? "This can't go ahead yet." : "Here is exactly what would change. Nothing is posted until you approve it."}`, "answered");
  }

  private reversibility(name: string, tool?: ToolSpec): Reversibility {
    return this.governance.register().find((g) => g.name === name)?.reversibility ?? (tool?.readOnly ? "none" : "simulation");
  }

  /**
   * AGT-27: reads run at once, but the turn's record (trace, tool audit, evidence, cards) keeps the order the
   * model asked for them, not the order they happened to finish. Each call records into its own slice of the
   * turn; the slices are appended in request order once all have finished.
   */
  private async callAll<R>(turn: TurnState, runs: ((sub: TurnState) => Promise<R>)[]): Promise<R[]> {
    const subs = runs.map((): TurnState => ({ ...turn, tools: [], outputs: [], results: [], cards: [], trace: [], calls: [] }));
    const settled = await Promise.allSettled(runs.map((run, k) => run(subs[k]!)));
    for (const sub of subs) {
      turn.tools.push(...sub.tools); turn.outputs.push(...sub.outputs); turn.results.push(...sub.results);
      turn.cards.push(...sub.cards); turn.trace.push(...sub.trace);
      if (sub.calls!.length) (turn.calls ??= []).push(...sub.calls!);
      turn.tainted ||= sub.tainted; turn.effectUncertain ||= sub.effectUncertain;
    }
    const failed = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) throw failed.reason;
    return settled.map((r) => (r as PromiseFulfilledResult<R>).value);
  }

  /** One governed tool call: authorizeTool → run → screenToolOutput, recorded either way. */
  private async call(turn: TurnState, agentWho: Who, person: string, tool: ToolSpec | undefined, name: string, args: Record<string, unknown>) {
    if (turn.accounting && tool && ["kuber_record", "kuber_journal"].includes(name) && args.date === undefined) {
      args = { ...args, date: turn.accounting.postingDate };
    }
    const t0 = Date.now(), inputHash = sha(JSON.stringify(args ?? {})), rev = this.reversibility(name, tool);
    const detail = describeArgs(args ?? {}), step = turn.step;
    turn.progress?.({ kind: "tool", tool: name, status: "started", detail, ...(step ? { step } : {}) });
    turn.log?.log({ kind: "tool", tool: name, status: "started", reversibility: rev, ...(step ? { step } : {}) });
    const refuse = (reason: string, flags: string[]) => {
      turn.tools.push({ tool: name, inputHash, outputHash: sha(""), ok: false, reversibility: rev, flags, ms: Date.now() - t0 });
      turn.log?.log({ kind: "tool", tool: name, status: "refused", ms: Date.now() - t0, reversibility: rev, ...(step ? { step } : {}) });
      turn.trace.push({ tool: name, ok: false });
      (turn.blockers ??= []).push(`${name} refused: ${firstLine(reason)}`);
      turn.progress?.({ kind: "tool", tool: name, status: "failed", detail: firstLine(`Refused: ${reason}`), ...(step ? { step } : {}) });
      return { ok: false as const, text: `Refused: ${reason}`, reason };
    };
    let verdict;
    try {
      verdict = await within(turn.signal, () => this.governance.authorizeTool(name, { tenant: agentWho.tenant, book: agentWho.book, onBehalfOf: person }));
    } catch (error) {
      if (!turn.signal.aborted) throw error;
      return refuse("The turn stopped before this tool ran.", ["interrupted"]);
    }
    if (turn.personalOnly && !personalTool(name, args, rev === "none"))
      return refuse("This needs Q-Kuber Premium. Your own books, reports, charts, payments and receipts are free.", ["premium"]);
    const untrusted = turn.tainted && rev !== "none" && rev !== "sandbox" && !writeAsked(name, turn.question);
    const untrustedWhy = "an earlier tool result contained instruction-like text, and you did not ask for a change in this turn";
    let zte: { requestId: string; risk: ZteRisk } | undefined;
    if (zteEnabled(agentWho.tenant)) {
      // ZTE: the guard decides this action (Auth, Scope, Ctx, Pre, LogReady) and records it on the turn's GASTI chain first.
      const reg = this.governance.register().find((g) => g.name === name);
      const entry: ZteToolEntry | null = reg ? { reversibility: reg.reversibility, dataClasses: reg.dataClasses, permission: reg.permission, ...(reg.risk ? { risk: reg.risk } : {}) } : null;
      const scope: ZteScope = !verdict.ok ? zteScopeOf(verdict.reason ?? "not authorized")
        : name === "kuber_commit" ? { ok: false, reason: "unauthorised", detail: "the copilot prepares plans; a person commits them", breach: true }
        : !tool ? { ok: false, reason: "not_registered", detail: `tool ${name} is not available to the copilot`, breach: false } : { ok: true };
      const zteTurn = turn.turnId ?? randomUUID();
      const v = await this.zteGuard().decide({ channel: "copilot", tenant: agentWho.tenant, book: agentWho.book, agent: agentWho.principal, onBehalfOf: person,
        turnId: zteTurn, taskId: turn.taskId ?? null, tool: name, args: args ?? {}, entry, scope,
        ctx: untrusted ? { ok: false, detail: untrustedWhy } : { ok: true } });
      if (v.decision === "escalate") (turn.zteApprovals ??= []).push({ requestId: v.requestId, turnId: zteTurn, tool: name, risk: v.risk, detail: describeArgs(args ?? {}), ...(v.stopped ? {} : { flagOnly: true }) });
      if (v.stopped) return refuse(v.message, [deniedFlag(v.breach ? `zte_breach:${v.reason}` : v.decision === "escalate" ? "zte_escalated" : `zte:${v.reason}`)]);
      zte = { requestId: v.requestId, risk: v.risk };
    }
    // ZTE only flags (unless it enforces): the platform's own permission, register and untrusted-write checks stay as they always were.
    if (!zte || !this.zteGuard().enforcing) {
      if (!verdict.ok) return refuse(verdict.reason ?? "not authorized", [deniedFlag(verdict.reason ?? "not authorized")]);
      if (!tool || name === "kuber_commit") return refuse(`tool ${name} is not available to the copilot`, [deniedFlag(`tool ${name} is not available to the copilot`)]);
      if (untrusted) return refuse(untrustedWhy, [deniedFlag("write_after_untrusted_instruction")]);
    }
    if (!tool) return refuse(`tool ${name} is not available to the copilot`, [deniedFlag(`tool ${name} is not available to the copilot`)]);
    // GASTI TOOL_INVOCATION (LENS design): a tool that changes anything is committed before it runs; an irreversible
    // one, or an instance action, runs only once its receipt is on the ledger.
    if (rev !== "none" && this.cell.gasti) {
      const committed = await this.commitTool(turn, agentWho, person, name, inputHash, rev, zte);
      if (!committed.ok) return refuse(committed.reason, [deniedFlag("gasti_unanchored")]);
    }
    let r: ToolResult;
    try { r = await within(turn.signal, () => tool.run(args ?? {}, turn.signal)); }
    catch (e) {
      if (turn.signal.aborted) {
        if (rev !== "none") turn.effectUncertain = true;
        return refuse(turn.effectUncertain ? "The tool was interrupted. Its effect must be checked." : "The tool exceeded the remaining turn time or was cancelled.", ["interrupted"]);
      }
      turn.tools.push({ tool: name, inputHash, outputHash: sha(errText(e)), ok: false, reversibility: rev, flags: ["error"], ms: Date.now() - t0 });
      turn.log?.log({ kind: "tool", tool: name, status: "failed", ms: Date.now() - t0, reversibility: rev, ...(step ? { step } : {}) });
      turn.trace.push({ tool: name, ok: false });
      turn.progress?.({ kind: "tool", tool: name, status: "failed", detail: firstLine(`Error: ${errText(e)}`), ...(step ? { step } : {}) });
      return { ok: false as const, text: `Error: ${errText(e)}`, reason: errText(e) };
    }
    const screened = this.governance.screenToolOutput(name, r.text);
    if (screened.flags.some((f) => f.startsWith("instruction_like:"))) turn.tainted = true;
    turn.outputs.push(r.text);
    turn.results.push({ tool: name, result: r });
    if (r.plan) turn.cards.push(r.plan);
    turn.tools.push({ tool: name, inputHash, outputHash: sha(r.text), ok: !r.isError, reversibility: rev, flags: screened.flags, ms: Date.now() - t0,
      ...(r.plan?.kind === "write" && r.plan.status === "proposed" ? { planId: r.plan.planId } : {}) });
    turn.trace.push({ tool: name, ok: !r.isError });
    if (r.isError) (turn.blockers ??= []).push(`${name} failed: ${firstLine(r.summary || screened.text || "no reason given")}`);
    turn.log?.log({ kind: "tool", tool: name, status: r.isError ? "failed" : "ok", ms: Date.now() - t0, reversibility: rev, ...(step ? { step } : {}) });
    (turn.calls ??= []).push({ tool: name, ok: !r.isError, args: args ?? {} });
    turn.progress?.({ kind: "tool", tool: name, status: r.isError ? "failed" : "ok", detail: firstLine(r.summary || (r.isError ? screened.text : "") || detail), ...(step ? { step } : {}) });
    if (r.plan) turn.progress?.({ kind: "plan", title: firstLine(r.plan.title), write: r.plan.kind === "write" });
    return { ok: !r.isError, text: screened.text, result: r };
  }

  /** Append the AgentToolInvoked commitment; for must-anchor tools, wait for its ledger receipt. */
  private async commitTool(turn: TurnState, agentWho: Who, person: string, name: string, inputHash: string, rev: Reversibility,
                           zte?: { requestId: string; risk: ZteRisk }): Promise<{ ok: true } | { ok: false; reason: string }> {
    const turnId = turn.turnId ?? randomUUID();
    const [env] = await this.cell.store.append("agent", agentWho.tenant, { streamId: `${agentWho.tenant}/agent-turn/${turnId}`, expected: "any",
      events: [{ type: "AgentToolInvoked", data: { turnId, bookId: agentWho.book, tool: name, inputHash, reversibility: rev, onBehalfOf: person,
        mode: turn.taskId ? "autonomous" as const : "supervised" as const, ...(turn.taskId ? { taskId: turn.taskId } : {}),
        ...(zte ? { zteRequestId: zte.requestId, risk: zte.risk } : {}) } }] },
      { principal: agentWho.principal });
    if (rev !== "irreversible" && !name.startsWith("kuber_instance")) return { ok: true };
    const anchored = await this.cell.gasti!.awaitAnchored(env!.eventId, 30_000);
    return anchored ? { ok: true } : { ok: false, reason: "the trust ledger did not confirm this action's receipt within 30 seconds, so it was not carried out; try again shortly" };
  }

  // ------------------------------------------------------------------ deterministic path
  private async withRules(r: Routed, who: Who, agentWho: Who, turn: TurnState,
                          done: (reply: string, outcome: TurnRecord["outcome"], extra?: { suggestions?: string[] }) => Promise<CopilotReply>,
                          alreadyRead = false): Promise<CopilotReply> {
    if (r.kind === "help") return done(r.text, "answered", { suggestions: HELP });
    if (r.kind === "clarify") return done(r.text, "answered", r.suggestions ? { suggestions: r.suggestions } : {});
    if (r.kind === "standing_rule") return this.captureRule(r.rule, who, agentWho, turn, done);
    if (r.kind === "chat") {
      if([...r.text.matchAll(/\d{4}-\d{2}-\d{2}/g)].length>1)return done("Give one posting date for this capture. Service-period dates need their own recognition schedule.","answered");
      // Capture path: channels parse it, the agent classifies it, policy decides whether it posts. Done as the person.
      const t0 = Date.now();
      if (zteEnabled(who.tenant)) {
        // ZTE: the capture the agent read from the person's words passes the guard like any other action.
        const allowed = await this.cell.identity.authorize(who.tenant, who.principal, "capture", { book: who.book }).then(() => null, (e: unknown) => e instanceof Error ? e.message : String(e));
        const v = await this.zteGuard().decide({ channel: "capture", tenant: who.tenant, book: who.book, agent: agentWho.principal, onBehalfOf: who.principal,
          turnId: turn.turnId ?? randomUUID(), taskId: turn.taskId ?? null, tool: "capture", args: { text: sha(r.text) },
          entry: { reversibility: "reversible", dataClasses: ["financial"], permission: "capture", risk: "R2" },
          scope: allowed === null ? { ok: true } : { ok: false, reason: "unauthorised", detail: allowed, breach: false }, ctx: { ok: true } });
        if (v.stopped) return done(v.message, "refused");
      }
      if (!zteEnabled(who.tenant) || !this.zteGuard().enforcing) await this.cell.identity.authorize(who.tenant, who.principal, "capture", { book: who.book });
      const res = await this.cell.channels.submitChat(who.tenant, who.book, r.text, who.principal, /\b(today|yesterday)\b/i.test(r.text)?this.clock():turn.accounting?.postingDate??this.clock());
      turn.tools.push({ tool: "capture", inputHash: sha(r.text), outputHash: sha(JSON.stringify(res ?? null)), ok: !!res, reversibility: "reversible", flags: ["as_person"], ms: Date.now() - t0 });
      turn.trace.push({ tool: "capture", ok: !!res });
      if (!res) return done("I couldn't read an amount and direction from that. Try \"Paid 450 to the plumber in cash\".", "answered");
      return done("Captured. Q-Kuber will classify it; if policy doesn't let it post on its own, it will wait for you in Review.", "answered");
    }
    const calls = r.kind === "read" ? r.calls.map((c) => ({ name: c.tool, args: c.args })) : r.intents.map((i) => ({ name: `kuber_${i.op}`, args: i.input }));
    const catalogue = kuberTools(this.cell, agentWho, this.clock);
    const errors: string[] = [];
    for (const c of alreadyRead ? [] : calls) {
      const res = await this.call(turn, agentWho, who.principal, catalogue.find((t) => t.name === c.name), c.name, c.args);
      if (!res.ok) errors.push("reason" in res ? res.reason : res.text);
    }
    const writes = turn.cards.filter((c) => c.kind === "write");
    const reads = turn.results.filter((x) => !x.result.isError && x.result.plan?.kind !== "write").map((x) => x.result.summary).filter(Boolean);
    const cite = policyCitation(writes);
    const reply = errors.length ? `That didn't work: ${errors.join("; ")}`
      : writes.some((c) => c.blocked) ? `This can't go ahead yet. The card shows what to resolve first.${cite ? ` ${cite}` : ""}`
      : writes.length ? `Here is exactly what would change. Nothing is posted until you approve it.${cite ? ` ${cite}` : ""}`
      : reads.join("\n");
    return done(reply + (turn.tainted ? "\nInstruction-like text was found in the returned data and ignored; it has no authority to change your books." : ""), errors.length && !turn.results.length ? "error" : "answered");
  }

  /**
   * Never captured: a standing rule stated in chat becomes a governed proposal (a classification rule
   * or a POL-900 policy change note), prepared through the same governed tool call as any plan. It is
   * never kept as conversation: the reply says so, and nothing changes until a person approves.
   */
  private async captureRule(rule: StandingRule, who: Who, agentWho: Who, turn: TurnState,
                            done: (reply: string, outcome: TurnRecord["outcome"], extra?: { suggestions?: string[] }) => Promise<CopilotReply>): Promise<CopilotReply> {
    const name = rule.kind === "classification" ? "kuber_propose_rule" : "kuber_propose_policy_change";
    const args = rule.kind === "classification" ? { pattern: rule.pattern, account: rule.account, statedAs: rule.statedAs } : { statement: rule.statement };
    const res = await this.call(turn, agentWho, who.principal, kuberTools(this.cell, agentWho, this.clock).find((t) => t.name === name), name, args);
    if (!res.ok) return done(`I couldn't prepare that rule as a proposal (${"reason" in res ? res.reason : res.text}). I don't keep rules from our conversation, so nothing changes.`, "answered");
    const plan = turn.cards.at(-1);
    if (!plan || plan.blocked) {
      const why = plan ? plan.checks.filter((c) => c.blocking && !c.ok).map((c) => `${c.label}${c.detail ? ` (${c.detail})` : ""}`).join("; ") : "no proposal was prepared";
      return done(`I prepared that rule as a proposal, but it can't go ahead: ${why}. I don't keep rules from our conversation, so nothing changes.`, "answered");
    }
    const who2 = rule.kind === "classification" ? "A person with rules.manage approves it on the card" : "Under POL-900 a person records the note and an admin approves any new policy version";
    return done(`Captured as a proposal awaiting approval, not as something I remember from this conversation. ${plan.summary} ${who2}.`, "answered");
  }
}

/** ZTE Scope from the governance verdict's reason: a halt, a switch-off or a rate limit is not a breach; reaching for authority is. */
function zteScopeOf(reason: string): ZteScope {
  if (/switched off for this workspace/.test(reason)) return { ok: false, reason: "switched_off", detail: reason, breach: false };
  if (/is halted for this book/.test(reason)) return { ok: false, reason: "halted", detail: reason, breach: false };
  if (/^rate limit:/.test(reason)) return { ok: false, reason: "rate_limited", detail: reason, breach: false };
  if (/^authorization failed:/.test(reason)) return { ok: false, reason: "unauthorised", detail: reason, breach: false };
  if (/not in the tool register/.test(reason)) return { ok: false, reason: "not_registered", detail: reason, breach: true };
  return { ok: false, reason: "unauthorised", detail: reason, breach: true };
}
