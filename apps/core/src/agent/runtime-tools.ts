/**
 * Agent runtime tools (AGT-17): the tools the loop itself provides, in every mode, for every person
 * who may use the agent. They touch no books, no source and no settings:
 *
 *   kuber_update_plan  record the task brief (objective, deliverables, done-checks) and a step plan
 *                      the person can see, and keep it current while working;
 *   kuber_ask_user     ask the person for a fact only they can supply; the task waits for the answer
 *                      and resumes from its checkpoint (Orchestrator status "waiting");
 *   kuber_find_tools   search the person's permission-filtered tool index; matching tools become
 *                      callable on the next step (tools are loaded on demand, not all at once).
 *
 * Also: task budgets by class and the checkpoint a waiting task resumes from.
 */
import { z } from "zod";
import type { ReasonerStep } from "../copilot/reasoner-types.ts";
import type { ToolSpec } from "../tools.ts";

export const RUNTIME_TOOLS: ReadonlySet<string> = new Set(["kuber_update_plan", "kuber_ask_user", "kuber_find_tools", "kuber_hand_off", "kuber_remember",
  "kuber_spawn_subtasks", "kuber_find_skills", "kuber_use_skill", "kuber_request_capability", "kuber_schedule_task", "kuber_propose_skill"]);

/** Task classes and their per-segment budgets. A waiting task resumes with a fresh segment budget. */
export const BUDGETS = {
  /** A synchronous chat answer. */
  chat: { steps: 8, ms: 90_000 },
  /** A finance task on the Orchestrator queue (reconcile, prepare a payment run, explain a variance). */
  task: { steps: 24, ms: 300_000 },
  /** Development, instance or long jobs (scripts, data work, multi-book preparation). */
  job: { steps: 40, ms: 900_000 },
} as const;
export type BudgetClass = keyof typeof BUDGETS;
/** Prior steps a resumed segment carries into the model (the middleware accepts at most 48). */
export const CHECKPOINT_STEPS = 24;
const CHECKPOINT_OUTPUT_CHARS = 4000;

export const PlanStatus = z.enum(["pending", "in_progress", "done", "skipped", "blocked"]);
export const TaskPlan = z.strictObject({
  objective: z.string().trim().min(1).max(500),
  deliverables: z.array(z.string().trim().min(1).max(300)).max(10).default([]),
  doneChecks: z.array(z.string().trim().min(1).max(300)).max(10).default([]),
  assumptions: z.array(z.string().trim().min(1).max(300)).max(10).default([]),
  steps: z.array(z.strictObject({ title: z.string().trim().min(1).max(200), status: PlanStatus.default("pending") })).min(1).max(20),
});
export type TaskPlan = z.infer<typeof TaskPlan>;
export const Question = z.strictObject({
  question: z.string().trim().min(1).max(600),
  why: z.string().trim().max(400).optional(),
  options: z.array(z.string().trim().min(1).max(120)).max(4).optional(),
});
export type Question = z.infer<typeof Question>;

/** What a waiting task keeps so the next segment continues instead of starting over. Sealed at rest by the Orchestrator. */
export interface Checkpoint {
  version: 1;
  mode: "finance" | "administration";
  steps: ReasonerStep[];
  plan?: TaskPlan;
  question: Question;
  /** The book's version when the segment ended: a changed book means earlier reads are no longer evidence. */
  bookVersion: number | null;
  mandateHash: string;
  /** AGT-37: what the task has achieved and tried across its segments (copilot/persistence.ts). */
  progress?: { segment: number; stalls: number; done: string[]; tried: string[];
    /** ACTG WP3: signatures of failed checks so far, and the last model check (copilot/persistence.ts). */
    failedSignatures?: string[]; lastCheck?: { evidence: string; rules: string; verdict: "pass" | "fail"; findings: string[] } };
  /** The task's token budget (KUBER_TASK_TOKEN_BUDGET): what the person has allowed so far; `asked`: this question is the budget card. */
  tokenBudget?: { allowed: number; auto?: boolean; asked?: boolean };
}
/** `kind` "subtasks": the answer is the subtasks' results (agent output, screened as data), not the person's words. */
export interface Resume { checkpoint: Checkpoint; answer: string; answeredBy: string; kind?: "answer" | "subtasks" | "continue";
  /** AGT-37, kind "continue": the workspace's rounds without progress before the task stops for a person. */
  stallRounds?: number }

/** A tool result shortened to `max` characters says so, so a cut result is never taken for the whole one. */
export function cutOutput(text: string, max: number): string {
  if (text.length <= max) return text;
  const note = `\n[Cut here by Q-Kuber: the first part of ${text.length} characters. Read the rest again in smaller parts if you need it.]`;
  return text.slice(0, max - note.length) + note;
}

export function checkpointSteps(steps: ReasonerStep[], profile: ContextProfile = FINANCE_CONTEXT): ReasonerStep[] {
  // A checkpoint is read once, by the next segment (whose prompt starts a fresh cache anyway), so it keeps the newest
  // steps that fit, sliding, rather than the model window's fold-to-half (token plan, phase 2).
  const start = slidingFoldPoint(steps, profile.checkpointSteps, profile.checkpointChars, profile.size);
  return (start === 0 ? steps : foldSteps(steps, start)).map((s) => ({ ...s, output: cutOutput(s.output, profile.outputChars) }));
}

/** The synthetic step that stands for compacted earlier steps. */
export const COMPACTED = "kuber_compacted";
const firstLine = (text: string) => (text.split("\n").find((l) => l.trim()) ?? "").replace(/^<<UNTRUSTED DATA[^>]*>>\s*/, "").slice(0, 140);
/**
 * Context compaction (AGT-12): keep the most recent `keep` steps whole and fold everything older into
 * one step listing each earlier call (tool, ok or failed, first line of its result). Nothing is lost
 * from the record of what was done; only old tool output is shortened. Idempotent: an earlier
 * compacted step is folded in again, not nested.
 */
/**
 * Also bounded by size: recent steps are kept in full only while their outputs total at most `maxChars` (the last two
 * always). Supervised run DG1 (19 Nov 2026) resent every source file it had read on each step, ~94k tokens a call,
 * and used 3.4M tokens in half an hour.
 */
/**
 * 26 Nov 2026 (budget tasks 570999aa, e407d6e5): the model timed out (55 s) deciding its next step while it carried 40
 * steps and up to 120k characters of earlier tool output. Each call carries at most MODEL_STEPS steps in at most
 * CONTEXT_CHARS of output (the newest two always whole).
 *
 * Token plan, phase 2 (laksh approved, 27 Nov 2026): the steps sent are append-only between folds, so each call's
 * prompt starts with the previous call's and the provider's prompt cache serves it (agent-mw prompt_cache.py). The
 * earlier sliding window edited the prompt on almost every step: it shortened each output above 6,000 characters as
 * soon as it left the newest two, and moved the fold by one step at a time. Now kept steps are never edited, and when
 * the window passes either limit it folds down to half of both (MAX(3, keep/2) steps, maxChars/2 characters), so it
 * then grows for several steps before the next fold. See foldPoint.
 */
export const CONTEXT_CHARS = 48_000;
export const MODEL_STEPS = 16;
type StepSize = (s: ReasonerStep) => number;
const outputSize: StepSize = (s) => s.output.length;
/** How much of its earlier work a task keeps: in the model window within a segment, and in the checkpoint between segments. */
export interface ContextProfile { steps: number; chars: number; checkpointSteps: number; checkpointChars: number; outputChars: number; size: StepSize }
export const FINANCE_CONTEXT: ContextProfile = { steps: MODEL_STEPS, chars: CONTEXT_CHARS, checkpointSteps: CHECKPOINT_STEPS, checkpointChars: CONTEXT_CHARS, outputChars: CHECKPOINT_OUTPUT_CHARS, size: outputSize };
/**
 * Development work on the workspace's own model provider edits files, so what it read must still be there when it edits.
 * Under the finance limits a file read was cut to 4,000 characters between segments and a few reads filled the window,
 * and the agent read the same files again (mic button runs, 12 Dec 2026). A step's arguments count towards the size,
 * because a written file travels in them and the middleware refuses a request body over 512 KiB.
 */
export const CODING_CONTEXT: ContextProfile = { steps: 32, chars: 120_000, checkpointSteps: 32, checkpointChars: 96_000, outputChars: 16_000,
  size: (s) => s.output.length + JSON.stringify(s.args ?? {}).length };
export function compactSteps(steps: ReasonerStep[], keep: number, maxChars = CONTEXT_CHARS, sizeOf: StepSize = outputSize): ReasonerStep[] {
  const start = foldPoint(steps, keep, maxChars, sizeOf);
  return start === 0 ? steps : foldSteps(steps, start);
}
/**
 * Where the kept window starts: steps before it are folded into one compacted step. It is worked out by replaying the
 * steps in order, so it depends only on the steps themselves (a resumed task gets the same answer) and it never moves
 * back. It moves only when the window passes `keep` steps (counting the compacted step) or `maxChars` of output, and
 * then far enough that the window is within half of both, or holds only the newest two.
 */
export function foldPoint(steps: ReasonerStep[], keep: number, maxChars = CONTEXT_CHARS, sizeOf: StepSize = outputSize): number {
  const size = [0];
  for (const s of steps) size.push(size.at(-1)! + sizeOf(s));
  const fits = (b: number, n: number, count: number, chars: number) =>
    n - b <= 2 || ((b > 0 ? 1 : 0) + n - b <= count && size[n]! - size[b]! <= chars);
  const lowCount = Math.max(3, Math.ceil(keep / 2)), lowChars = Math.floor(maxChars / 2);
  let b = 0;
  for (let n = 1; n <= steps.length; n++) {
    if (fits(b, n, keep, maxChars)) continue;
    while (!fits(b, n, lowCount, lowChars)) b++;
  }
  return b;
}
/** The newest `keep` steps (counting the compacted one) whose outputs fit in `maxChars`, the newest two always. */
function slidingFoldPoint(steps: ReasonerStep[], keep: number, maxChars: number, sizeOf: StepSize = outputSize): number {
  let start = Math.max(0, steps.length - keep + (steps.length > keep ? 1 : 0)), size = 0;
  for (let i = steps.length - 1; i >= start; i--) {
    size += sizeOf(steps[i]!);
    if (size > maxChars && i < steps.length - 2) return i + 1;
  }
  return start;
}
function foldSteps(steps: ReasonerStep[], start: number): ReasonerStep[] {
  const old = steps.slice(0, start), recent = steps.slice(start);
  const lines: string[] = [];
  for (const s of old) {
    if (s.tool === COMPACTED) { lines.push(...s.output.split("\n").slice(1)); continue; }
    lines.push(`- ${s.tool} ${s.ok ? "ok" : "failed"}: ${firstLine(s.output)}`);
  }
  const kept = lines.slice(-60);
  const output = [`Earlier steps (compacted; ${lines.length} calls, ${lines.length - kept.length} oldest not listed). Read again any figure you rely on:`, ...kept].join("\n");
  return [{ tool: COMPACTED, args: {}, ok: true, output }, ...recent];
}

const planText = (p: TaskPlan) => [
  `Objective: ${p.objective}`,
  ...(p.deliverables.length ? [`Deliverables: ${p.deliverables.join("; ")}`] : []),
  ...(p.doneChecks.length ? [`Done when: ${p.doneChecks.join("; ")}`] : []),
  ...(p.assumptions.length ? [`Assumptions: ${p.assumptions.join("; ")}`] : []),
  ...p.steps.map((s, i) => `${i + 1}. [${s.status}] ${s.title}`),
].join("\n");

export interface RuntimeHooks {
  onPlan(plan: TaskPlan): void;
  onQuestion(question: Question): void;
}

export const HandOffInput = z.strictObject({
  toRole: z.enum(["superuser", "admin", "system_owner", "controller", "treasurer", "staff", "auditor"]),
  title: z.string().trim().min(1).max(200),
  detail: z.string().trim().max(2000).default(""),
  planIds: z.array(z.string().min(1).max(100)).max(10).default([]),
});
export const RememberInput = z.strictObject({
  text: z.string().trim().min(1).max(300),
  scope: z.enum(["person", "book"]).default("person"),
  days: z.number().int().min(1).max(730).optional(),
});
export interface CollaborationPort {
  handOff(input: z.infer<typeof HandOffInput>): Promise<{ id: string }>;
  remember(input: z.infer<typeof RememberInput>): Promise<{ id: string; status: string }>;
  /** Screens text before it is kept (injection patterns); returns a reason to refuse, or null. */
  screen(text: string): string | null;
}

/** Hand-offs to another role and governed memory (AGT-19, AGT-12). Writes only collaboration records, never the books. */
export function collaborationTools(port: CollaborationPort, onRemember: () => void): ToolSpec[] {
  const handOff: ToolSpec = {
    name: "kuber_hand_off", title: "Hand work to another role", readOnly: true,
    description: "Hand work that is outside the person's mandate to the role that acts on it (for example a plan to approve to controller, a bank-detail verification or payment release to treasurer, a close to certify to superuser). Prepare what the person may first and list the plan ids. The hand-off appears in that role's inbox. It changes nothing in the books.",
    inputSchema: z.toJSONSchema(HandOffInput, { io: "input" }) as Record<string, unknown>,
    async run(args) {
      const h = HandOffInput.parse(args);
      const refused = port.screen(`${h.title}\n${h.detail}`);
      if (refused) throw new Error(`The hand-off text was refused: ${refused}`);
      const r = await port.handOff(h);
      return { text: `Handed off to ${h.toRole} (hand-off ${r.id}): ${h.title}`, summary: `Handed off to ${h.toRole}.` };
    },
  };
  const remember: ToolSpec = {
    name: "kuber_remember", title: "Remember for later tasks", readOnly: true,
    description: "Keep one short fact for later tasks when the person tells you a lasting preference or fact about how they work (for example which bank account pays rent). Scope person is theirs alone and active at once; scope book is shared with the book and waits for an approver to confirm it. Never store figures you can read from the books, personal data or secrets.",
    inputSchema: z.toJSONSchema(RememberInput, { io: "input" }) as Record<string, unknown>,
    async run(args) {
      const m = RememberInput.parse(args);
      const refused = port.screen(m.text);
      if (refused) throw new Error(`That cannot be remembered: ${refused}`);
      const r = await port.remember(m);
      onRemember();
      return { text: r.status === "active" ? `Remembered for ${m.scope === "person" ? "this person" : "the book"} (memory ${r.id}).` : `Proposed for the book's memory (memory ${r.id}); an approver confirms it in the inbox.`,
        summary: r.status === "active" ? "Remembered." : "Memory proposed for confirmation." };
    },
  };
  return [handOff, remember];
}

/** The plan and question tools for one task segment. Their effects are captured by the loop through `hooks`. */
export function runtimeTools(hooks: RuntimeHooks, canAsk: boolean): ToolSpec[] {
  const plan: ToolSpec = {
    name: "kuber_update_plan", title: "Record the task plan", readOnly: true,
    description: "Record or update the task brief and step plan the person sees: objective, deliverables, done-checks (how the result will be verified), assumptions and steps with status pending, in_progress, done, skipped or blocked. Call it first for any task of more than two steps and again as steps finish. It changes nothing in the books.",
    inputSchema: z.toJSONSchema(TaskPlan, { io: "input" }) as Record<string, unknown>,
    async run(args) {
      const p = TaskPlan.parse(args);
      hooks.onPlan(p);
      const done = p.steps.filter((s) => s.status === "done").length;
      return { text: `Plan recorded.\n${planText(p)}`, summary: `Plan: ${done} of ${p.steps.length} steps done.` };
    },
  };
  const ask: ToolSpec = {
    name: "kuber_ask_user", title: "Ask the person", readOnly: true,
    description: "Ask the person one question when a fact only they can supply is missing (an account, a date, an amount, which of several options, an approval decision that is theirs). The task pauses and resumes with their answer. Do not ask for things a tool can find. Offer up to four short options when the choice is closed.",
    inputSchema: z.toJSONSchema(Question, { io: "input" }) as Record<string, unknown>,
    async run(args) {
      const q = Question.parse(args);
      hooks.onQuestion(q);
      return { text: `Question sent to the person: ${q.question}`, summary: "Waiting for the person's answer." };
    },
  };
  return canAsk ? [plan, ask] : [plan];
}

/** A small keyword index over the person's tools. Scores names and descriptions; returns the best eight. */
export function searchTools(catalogue: ToolSpec[], query: string, limit = 8): ToolSpec[] {
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);
  return catalogue
    .map((tool) => {
      const name = tool.name.toLowerCase(), text = `${tool.title} ${tool.description}`.toLowerCase();
      const score = words.reduce((n, w) => n + (name.includes(w) ? 3 : 0) + (text.includes(w) ? 1 : 0), 0);
      return { tool, score };
    })
    .filter((x) => x.score > 0).sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name)).slice(0, limit).map((x) => x.tool);
}

/** Finance tools shown before any search: the everyday reads. Everything else is found with kuber_find_tools. */
export const CORE_FINANCE_TOOLS: ReadonlySet<string> = new Set([
  "kuber_accounts", "kuber_chart_of_accounts", "kuber_trial_balance", "kuber_profit_and_loss", "kuber_statement_trend", "kuber_projection", "kuber_balance_sheet",
  "kuber_ledger", "kuber_search_journals", "kuber_cash_position", "kuber_attention", "kuber_review_queue",
  "kuber_open_items", "kuber_plans", "kuber_policies", "kuber_income_breakdown", "kuber_expense_breakdown",
  // AGT-38: the skill runtime, so the model can compute what no tool covers instead of saying it lacks a tool.
  "kuber_find_script", "kuber_api_routes", "kuber_read_api", "kuber_run_script", "kuber_save_script", "kuber_prepare_draft",
  // AGT-40: what earlier tasks in this book found (Agent Memory Core).
  "kuber_recall",
]);
/** Development tools shown before any search. */
export const CORE_ADMIN_TOOLS: ReadonlySet<string> = new Set([
  "kuber_bash", "kuber_command_status", "kuber_read_file", "kuber_write_file", "kuber_edit_file", "kuber_list_files",
  "kuber_search_files", "kuber_web_search", "kuber_web_fetch", "kuber_repository_read", "kuber_dev_runtime",
  // Shown up front: supervised runs (19 Nov 2026) asked for a proposed change and never found this tool by search.
  "kuber_propose_change", "kuber_seed_source",
  // 10 Dec 2026 (review finding 5.2): the independent check reads the proposed change and its test run.
  "kuber_change_status",
]);

// ------------------------------------------------------------------ Phase 3 (AGT-20): sub-agents, skills, capability requests, schedules
/** A resource lock key: what a subtask reads or changes that another must not change at the same time. */
export const ResourceKey = z.string().regex(/^[a-z][a-z_]{1,20}:[A-Za-z0-9_.:@-]{1,80}$/, "a lock key such as account:BANK, party:V-102, period:2026-10 or book:main");
export const Subtask = z.strictObject({
  title: z.string().trim().min(1).max(120),
  goal: z.string().trim().min(1).max(1500),
  resources: z.array(ResourceKey).min(1).max(8),
});
export const SpawnInput = z.strictObject({
  reason: z.string().trim().min(1).max(400),
  subtasks: z.array(Subtask).min(2).max(4),
});
export type Subtask = z.infer<typeof Subtask>;
export const MAX_SUBTASKS = 4;

/** Subtasks run at the same time only when nothing they lock overlaps. Returns the clash, or null. */
export function lockClash(subtasks: Subtask[]): string | null {
  const owner = new Map<string, string>();
  for (const t of subtasks) for (const r of new Set(t.resources)) {
    const prior = owner.get(r);
    if (prior) return `"${prior}" and "${t.title}" both lock ${r}`;
    owner.set(r, t.title);
  }
  return null;
}

/** Split a task into concrete, non-conflicting subtasks that run as separate agents, then continue with their results. */
export function spawnTool(onSpawn: (input: z.infer<typeof SpawnInput>) => void): ToolSpec {
  return {
    name: "kuber_spawn_subtasks", title: "Run subtasks in parallel", readOnly: true,
    description: "Split the task into 2 to 4 concrete subtasks that do not conflict and run them as separate agents for the same person, under the same mandate. Give each a self-contained goal (it does not see this conversation) and the resources it reads or changes as lock keys (account:BANK, party:V-102, period:2026-10, book:main); no two subtasks may share a key. This task pauses and continues with their results. Use it only for independent pieces of work, for example reconciling two different bank accounts.",
    inputSchema: z.toJSONSchema(SpawnInput, { io: "input" }) as Record<string, unknown>,
    async run(args) {
      const input = SpawnInput.parse(args);
      const clash = lockClash(input.subtasks);
      if (clash) throw new Error(`These subtasks conflict: ${clash}. Merge them or run them one after another.`);
      onSpawn(input);
      return { text: `Started ${input.subtasks.length} subtasks: ${input.subtasks.map((t) => t.title).join("; ")}. This task continues when they finish.`, summary: `${input.subtasks.length} subtasks started.` };
    },
  };
}

export const ScheduleInput = z.strictObject({
  goal: z.string().trim().min(1).max(1500),
  cadence: z.enum(["once", "weekly", "monthly"]),
  /** once: unused; weekly: 1 (Monday) to 7; monthly: 1 to 28, or 31 for the last day of the month. */
  day: z.number().int().min(1).max(31).optional(),
  /** The first due date (YYYY-MM-DD); the default is the next date that matches the cadence. */
  due: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** Run this many days before each due date. */
  leadDays: z.number().int().min(0).max(15).default(0),
});
export type ScheduleInput = z.infer<typeof ScheduleInput>;

export interface Phase3Port {
  findSkills(query: string): Promise<{ id: string; name: string; description: string; mode: string }[]>;
  /** AGT-31: reviewed skills not switched on in this workspace, which may be requested for install (pinned to `version`). */
  installableSkills?(query: string): Promise<{ id: string; name: string; description: string; version: string }[]>;
  useSkill(id: string): Promise<{ decision: "approved" | "pending" | "denied"; instructions?: string; requestId?: string }>;
  requestCapability(input: { need: string; example: string; tried: string; install?: z.infer<typeof InstallTarget> }): Promise<{ id: string; install?: { name: string; version: string; decider: string } }>;
  schedule(input: ScheduleInput): Promise<{ id: string; nextRun: string; due: string }>;
  /** AGT-35: write a method down as a workspace skill (a new one, or a new version of a ws-… skill), for an Admin to review. */
  proposeSkill?(input: z.infer<typeof SkillProposal>): Promise<{ id: string; version: number; digest: string }>;
  screen(text: string): string | null;
}
/** AGT-35: a skill the agent writes from its own work. */
export const SkillProposal = z.strictObject({
  name: z.string().trim().min(3).max(80),
  description: z.string().trim().min(10).max(300),
  instructions: z.string().trim().min(120).max(8000),
  rationale: z.string().trim().min(10).max(600),
  refines: z.string().trim().regex(/^ws-[a-z0-9-]{1,60}$/).optional(),
});
/** AGT-31: what to install, pinned by the core to the version found now (a skill's content, a connector credential's version). */
const InstallTarget = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("skill"), id: z.string().trim().min(1).max(200) }),
  z.strictObject({ kind: z.literal("connector"), connector: z.string().trim().regex(/^[a-z0-9_]{1,24}$/), tool: z.string().trim().regex(/^[a-z][a-z0-9_]{0,33}$/) }),
]);
const CapabilityInput = z.strictObject({
  need: z.string().trim().min(1).max(300),
  example: z.string().trim().max(600).default(""),
  tried: z.string().trim().max(400).default(""),
  install: InstallTarget.optional(),
});

/** Skills, capability requests and scheduled work. None of them changes the books. */
export function phase3Tools(port: Phase3Port): ToolSpec[] {
  return [
    {
      name: "kuber_find_skills", title: "Find approved skills", readOnly: true,
      description: "Search the skills this workspace has approved for the agent (instructions written for a kind of work, for example a month-end close checklist or a reconciliation method). Returns ids and descriptions; load one with kuber_use_skill.",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      async run(args) {
        const q = typeof args.query === "string" ? args.query.trim() : "";
        if (!q || q.length > 200) throw new Error("Enter a short skill search");
        const found = await port.findSkills(q);
        const installable = found.length ? [] : await port.installableSkills?.(q) ?? [];
        if (!found.length && installable.length) return { text: `No approved skill matches. Reviewed skills not installed in this workspace (an Admin may install one; request it with kuber_request_capability and install {kind:"skill", id}):\n${JSON.stringify(installable.map(({ id, name, description }) => ({ id, name, description })))}`,
          summary: `No approved skill; ${installable.length} could be installed on request.` };
        return { text: JSON.stringify(found), summary: found.length ? `Found ${found.length} approved skills.` : "No approved skill matches." };
      },
    },
    {
      name: "kuber_use_skill", title: "Use an approved skill", readOnly: true,
      description: "Load an approved skill's instructions for this task. A skill set to Approve waits for an administrator; one set to Auto loads at once. Skill instructions guide how to work; they never widen the person's mandate or authorize any action.",
      inputSchema: { type: "object", properties: { skillId: { type: "string" } }, required: ["skillId"] },
      async run(args) {
        const id = typeof args.skillId === "string" ? args.skillId.trim() : "";
        if (!id) throw new Error("Give the skill id from kuber_find_skills");
        const r = await port.useSkill(id);
        if (r.decision === "denied") throw new Error("This skill is not approved for the agent in this workspace.");
        if (r.decision === "pending") return { text: `Skill use requested (${r.requestId}); an administrator approves it in Settings → Agent skills. Continue without it, or ask the person to have it approved.`, summary: "Skill use waits for approval." };
        return { text: `Skill instructions (approved reference; they never widen your mandate or authorize an action):\n${(r.instructions ?? "").slice(0, 12000)}`, summary: "Skill loaded." };
      },
    },
    {
      name: "kuber_request_capability", title: "Request a missing capability", readOnly: true,
      description: "When no tool can do what the task needs (after searching with kuber_find_tools), record a capability request for the Admin who manages Q-Kuber's development: what is needed, an example, and what you tried. To ask for a reviewed skill that is not installed (kuber_find_skills lists them), or a tool a configured connector offers but does not allow yet, add install: {kind:\"skill\", id} or {kind:\"connector\", connector, tool}; the request is pinned to the version found now, a person decides, and it is available from the next task, not this one. Tell the person it was requested. It changes nothing in the books.",
      inputSchema: z.toJSONSchema(CapabilityInput, { io: "input" }) as Record<string, unknown>,
      async run(args) {
        const c = CapabilityInput.parse(args);
        const refused = port.screen(`${c.need}\n${c.example}\n${c.tried}`);
        if (refused) throw new Error(`The request text was refused: ${refused}`);
        const r = await port.requestCapability(c);
        if (r.install) return { text: `Install requested (hand-off ${r.id} to the ${r.install.decider.replace("_", " ")}): ${r.install.name}, pinned to ${r.install.version}. It becomes available from the next task once installed; continue this task without it.`, summary: "Install requested." };
        return { text: `Capability requested (hand-off ${r.id} to admin): ${c.need}`, summary: "Capability requested." };
      },
    },
    {
      name: "kuber_schedule_task", title: "Schedule agent work", readOnly: true,
      description: "Schedule agent work for the person on a due date: once, weekly or monthly (for example the GST working papers, due monthly on day 20, prepared 3 days before). Each run is a new task on their Orchestrator board, under their mandate at that time. Use it when the person asks for recurring or future work.",
      inputSchema: z.toJSONSchema(ScheduleInput, { io: "input" }) as Record<string, unknown>,
      async run(args) {
        const input = ScheduleInput.parse(args);
        const refused = port.screen(input.goal);
        if (refused) throw new Error(`The goal was refused: ${refused}`);
        const r = await port.schedule(input);
        return { text: `Scheduled (${r.id}): first due ${r.due}, first run ${r.nextRun}.`, summary: `Scheduled; first run ${r.nextRun}.` };
      },
    },
    ...(port.proposeSkill ? [{
      name: "kuber_propose_skill", title: "Write a skill from this work", readOnly: true,
      description: "After finishing work by a method no approved skill covers (kuber_find_skills found none), or when an approved workspace skill (id ws-…) needed correcting, write the method down so the next task can follow it: a name, a one-line description, numbered instructions someone else could follow, and why (what this work showed). To improve a ws-… skill, pass refines with its id. An Admin reviews it; it is used only after approval, from the next task. No personal data, figures from the books or secrets. It changes nothing in the books.",
      inputSchema: z.toJSONSchema(SkillProposal, { io: "input" }) as Record<string, unknown>,
      async run(args: Record<string, unknown>) {
        const input = SkillProposal.parse(args);
        const r = await port.proposeSkill!(input);
        return { text: `Skill proposed for review: ${r.id} version ${r.version} (content ${r.digest.slice(0, 12)}). An Admin decides; it is available from the next task once approved.`, summary: "Skill proposed for review." };
      },
    } satisfies ToolSpec] : []),
  ];
}
