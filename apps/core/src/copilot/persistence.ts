/**
 * AGT-37: a task keeps working until its goal is met.
 *
 * A background task runs in segments (a segment's step and time budget is only how often its work is saved, not a
 * reason to stop). After each segment that did not finish, the task continues from its checkpoint with a strategy
 * review: what was tried, which calls failed and why, and an instruction to take a different approach. It stops only
 * when a person must act (a key, billing, an approval, an answer, the allowance) or when it made no progress for the
 * workspace's "rounds without progress" in a row, and then it says exactly what it tried and what it needs.
 *
 * Progress is something new: a tool call that succeeded with arguments not seen succeeding before, or a plan step
 * newly done. Repeating a read, re-planning, or failing again is not progress.
 */
import { createHash } from "node:crypto";
import type { ReasonerStep } from "./reasoner-types.ts";
import type { TaskPlan } from "../agent/runtime-tools.ts";

/** Rounds in a row without progress before a task stops for a person, when the workspace's Admin has not set one. */
export const DEFAULT_STALL_ROUNDS = 3;
/** The same call (tool and arguments) failing this many times in one task gets a "change approach" step. */
export const REPEAT_FAILURES = 2;
const DONE_MAX = 400, TRIED_MAX = 24;

/** Carried in the checkpoint from segment to segment. */
export interface TaskProgress {
  /** Segments run so far, this one included. */
  segment: number;
  /** Segments in a row, up to this one, that made no progress. */
  stalls: number;
  /** Short hashes of what is already achieved: successful calls (tool and arguments) and plan steps done. */
  done: string[];
  /** Failed approaches across segments, newest last: "tool(args): first line of the error". */
  tried: string[];
  /** ACTG WP3: signatures of the checks that failed so far, newest last (failureSignature). */
  failedSignatures?: string[];
  /** ACTG WP3: the last independent model check, reused while the books, the calls made and the rule findings are unchanged. */
  lastCheck?: CheckMemo;
}
export interface CheckMemo { evidence: string; rules: string; verdict: "pass" | "fail"; findings: string[] }

/** Steps the loop adds for its own bookkeeping: never progress, never an approach that "failed". */
const BOOKKEEPING = new Set(["kuber_continue", "kuber_finish_check", "kuber_check_findings", "kuber_strategy", "kuber_compacted", "kuber_update_plan", "kuber_find_tools", "kuber_find_skills", "kuber_remember"]);

const h = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const stable = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));
export const callKey = (tool: string, args: unknown) => `${tool}(${stable(args ?? {})})`;
const firstLine = (t: string) => (t.split("\n").find((l) => l.trim()) ?? "").replace(/^<<UNTRUSTED DATA[^>]*>>\s*/, "").replace(/^Not run:\s*/, "").slice(0, 160);
const shortArgs = (args: unknown) => { const s = stable(args ?? {}); return s === "{}" ? "" : s.length > 80 ? s.slice(0, 79) + "…" : s; };

/** How many times this exact call has already failed in these steps. */
export function failuresOf(steps: ReasonerStep[], tool: string, args: unknown): number {
  const key = callKey(tool, args);
  return steps.filter((s) => !s.ok && !s.refused && !BOOKKEEPING.has(s.tool) && callKey(s.tool, s.args) === key).length;
}

/** The progress record at the end of a segment, from the previous segment's record (none on the first). */
export function progressOf(steps: ReasonerStep[], plan: TaskPlan | undefined, prev: TaskProgress | undefined): TaskProgress & { advanced: boolean } {
  const done = new Set(prev?.done ?? []);
  let advanced = false;
  const add = (k: string) => { const x = h(k); if (!done.has(x)) { done.add(x); advanced = true; } };
  for (const s of steps) if (s.ok && !BOOKKEEPING.has(s.tool) && s.tool !== "kuber_ask_user" && s.tool !== "kuber_task_message") add(callKey(s.tool, s.args));
  for (const st of plan?.steps ?? []) if (st.status === "done") add(`plan:${st.title}`);
  const tried = [...(prev?.tried ?? [])];
  for (const s of steps) if (!s.ok && !s.refused && !BOOKKEEPING.has(s.tool)) {
    const line = `${s.tool}(${shortArgs(s.args)}): ${firstLine(s.output)}`;
    if (!tried.includes(line)) tried.push(line);
  }
  return { segment: (prev?.segment ?? 0) + 1, stalls: advanced ? 0 : (prev?.stalls ?? 0) + 1, done: [...done].slice(-DONE_MAX), tried: tried.slice(-TRIED_MAX),
    ...(prev?.failedSignatures ? { failedSignatures: prev.failedSignatures } : {}), ...(prev?.lastCheck ? { lastCheck: prev.lastCheck } : {}), advanced };
}

/**
 * ACTG WP3 (laksh approved, 27 Nov 2026): no-progress detection by failure signature (ACTG plan section 6.2). In the
 * 27 Nov benchmark every two-round task failed its check in round 1 and re-checked the same tool results in round 2; the
 * bank-rec task did that three times. A check that fails again with nothing new (the same books, the same successful
 * calls, the same failed rules) ends the task at once instead of after DEFAULT_STALL_ROUNDS rounds, and the model check
 * is not paid for again while nothing it could look at has changed.
 *
 * Nothing that changes without real progress goes into a signature: no timestamps, ids or prose (a model finding counts
 * by its rule, not its wording).
 */
export const SIGNATURES_MAX = 8;
/** What the check could look at: the book's version and every successful call (tool and arguments) and plan step done so far. */
export function evidenceKey(done: string[], bookVersion: number | null): string {
  return h(`${bookVersion ?? "-"}|${[...new Set(done)].sort().join(",")}`);
}
/** The failed rules of a check, order-free. */
export function rulesKey(outcomes: { ruleId: string; reasonCode: string }[]): string {
  return [...new Set(outcomes.map((o) => `${o.ruleId}:${o.reasonCode}`))].sort().join(",");
}
export function failureSignature(goal: string, evidence: string, outcomes: { ruleId: string; reasonCode: string }[]): string {
  return h(`${goal.trim()}|${evidence}|${rulesKey(outcomes)}`);
}

/** What the agent is told when its task continues: why the last segment stopped, what failed, and to change approach. */
export function strategyReview(why: string, progress: TaskProgress | undefined, stallRounds: number): string {
  const tried = progress?.tried ?? [];
  const stalled = progress?.stalls ?? 0;
  return [
    `This task continues (segment ${(progress?.segment ?? 0) + 1}). The previous segment stopped because ${why}.`,
    tried.length ? `Approaches that failed so far (do not repeat them unchanged):\n${tried.map((t) => `- ${t}`).join("\n")}` : "",
    stalled
      ? `The last ${stalled === 1 ? "segment" : `${stalled} segments`} made no progress. The approach so far is not working: take a clearly different one. For example find other tools with kuber_find_tools, read the data another way, break the work into smaller pieces, or split it into subtasks.${stalled + 1 >= stallRounds ? " If this segment also makes no progress the task stops and asks the person, so if something only a person can provide is missing (a key, an approval, a fact), ask for it now with kuber_ask_user." : ""}`
      : "Continue from where it stopped. If a step failed, choose a different way to do it rather than the same call again.",
    "Keep going until the person's goal is met. Report blocked only when a person must act, and then say exactly what they need to do.",
  ].filter(Boolean).join("\n\n");
}

/** The step pushed when the same call has failed again within the task. */
export function repeatedFailureNote(tool: string, times: number): string {
  return `${tool} has now failed ${times} times with the same arguments. Do not call it again unchanged. Change approach: different arguments, a different tool (kuber_find_tools lists more), a smaller piece of the work, or ask the person with kuber_ask_user if only they can unblock it.`;
}

/** Why the task stopped for a person after making no progress, with what it tried. */
export function stalledReason(progress: TaskProgress, why?: string): string {
  const tried = progress.tried.slice(-4);
  return `Needs you: ${progress.stalls} rounds in a row made no progress${tried.length ? ", even after changing approach" : ""}.${why ? ` The last one stopped because ${why.replace(/\.$/, "")}.` : ""}${tried.length ? ` Last attempts: ${tried.join("; ")}.` : ""} Tell the agent what to try, or give it what it is missing, and it continues.`;
}
