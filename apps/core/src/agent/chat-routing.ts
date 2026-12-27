/**
 * AGT-36: where a chat turn runs. The agent answers in the conversation by default, inline, under the chat
 * budget (BUDGETS.chat), with live progress streamed to the person. Work goes to the Orchestrator queue only
 * when it is genuinely long or the platform is busy, and the person is always told why:
 *
 * - before the turn (`routeChat`): development and instance work (the job budget and the sandbox), an explicit
 *   request to work in the background or on a schedule, or no inline capacity (too many inline turns in this
 *   process or for this person, or the machine's run queue is over its limit). Nothing is queued for its
 *   topic alone: a reconciliation or a close that the rules or the model finish in a few steps is answered here;
 * - after the turn (`offerBackground`): the inline turn used its whole step or time budget without finishing. Q-Kuber
 *   asks the person whether to run it in the background; it never moves work by itself.
 *
 * Each background task from chat is its own thread (its own project), so several run side by side; development
 * work keeps the chat's project so its sandbox files carry over and its runs stay in order.
 *
 * Both paths run as the same person under the same mandate, tools, identity checks, maker-checker plans and
 * audit records. Queued work additionally gets the independent checker (AGT-18). Thresholds are configurable:
 * KUBER_INLINE_CHAT_CONCURRENCY (per process, default 8), KUBER_INLINE_CHAT_PER_PERSON (default 2) and
 * KUBER_INLINE_CHAT_MAX_LOAD (one-minute load average per CPU, default 2; 0 turns the check off).
 */
import { availableParallelism, loadavg } from "node:os";
import type { CopilotReply } from "../copilot/index.ts";
import { suppliedExample } from "../copilot/router.ts";

export type ChatRoute =
  | { path: "inline" }
  | { path: "queue"; reason: ChatQueueReason; message: string }
  /** Asks the person first: runs in the background only if they say yes. */
  | { path: "ask"; reason: "busy"; message: string };
export type ChatQueueReason = "background_requested";

export interface InlineLimits { concurrency: number; perPerson: number; maxLoadPerCpu: number }
const int = (raw: string | undefined, fallback: number, min: number, max: number) => {
  const n = Number(raw);
  return Number.isFinite(n) && raw !== undefined && raw !== "" ? Math.max(min, Math.min(max, Math.trunc(n))) : fallback;
};
export function inlineLimits(env: NodeJS.ProcessEnv = process.env): InlineLimits {
  const load = Number(env.KUBER_INLINE_CHAT_MAX_LOAD);
  return {
    concurrency: int(env.KUBER_INLINE_CHAT_CONCURRENCY, 8, 1, 256),
    perPerson: int(env.KUBER_INLINE_CHAT_PER_PERSON, 2, 1, 16),
    maxLoadPerCpu: env.KUBER_INLINE_CHAT_MAX_LOAD !== undefined && Number.isFinite(load) && load >= 0 ? load : 2,
  };
}

// An ask to run in the background, not a mention of one: "A background task was left blocked…" is a question about
// background tasks and is answered in the chat (supervised run DC3, 19 Nov 2026).
const BACKGROUND = /\b((run|do|start|put|move|continue|work on|handle|send) (it|this|that|the (task|job|work))? ?(in the background|as a background (task|job)|later|overnight)|in the background\b(?! (task|job)s? (was|were|is|are|got|get|stay))|queue (it|this)|when you('| ha)ve time)\b/i;

/** Admission for inline turns: a small in-process counter (per process and per person). */
export class InlineGate {
  private total = 0;
  private readonly people = new Map<string, number>();
  constructor(private readonly limits: InlineLimits = inlineLimits(), private readonly load: () => number = () => loadavg()[0]! / Math.max(1, availableParallelism())) {}
  /** Why inline work cannot start now, or null when there is room. */
  busy(person: string): string | null {
    if (this.total >= this.limits.concurrency) return `${this.total} answers are already running on this server`;
    if ((this.people.get(person) ?? 0) >= this.limits.perPerson) return `you already have ${this.people.get(person)} answers in progress`;
    if (this.limits.maxLoadPerCpu > 0) { const l = this.load(); if (l >= this.limits.maxLoadPerCpu) return `the server is under heavy load (${l.toFixed(1)} per CPU)`; }
    return null;
  }
  /** Take a slot; the returned function gives it back (idempotent). */
  enter(person: string): () => void {
    this.total++; this.people.set(person, (this.people.get(person) ?? 0) + 1);
    let left = false;
    return () => {
      if (left) return; left = true;
      this.total--; const n = (this.people.get(person) ?? 1) - 1;
      if (n > 0) this.people.set(person, n); else this.people.delete(person);
    };
  }
  get active() { return this.total; }
}

/** Decide before the turn runs. `mode` is the resolved mode (administration means development or instance work). */
export function routeChat(text: string, mode: "finance" | "administration", busy: string | null): ChatRoute {
  if (suppliedExample(text)) return { path: "inline" };
  if (BACKGROUND.test(text)) return { path: "queue", reason: "background_requested", message: "You asked for this to run in the background." };
  // laksh (17 Nov 2026): nothing moves to the Orchestrator without the person's consent, a busy server included.
  if (busy) return { path: "ask", reason: "busy", message: `Q-Kuber is busy right now (${busy}). Shall I run this in the background? It starts as soon as there is room and you can keep chatting. Or ask again in a moment and I will answer here.` };
  return { path: "inline" };
}

/**
 * After an inline turn: it ran out of its step or time budget. Q-Kuber does not move the work by itself; it asks
 * the person, offering to run the same request as a background thread. Null when there is nothing to offer.
 */
export interface BackgroundOffer { message: string; text: string }
export function offerBackground(question: string, answer: CopilotReply): BackgroundOffer | null {
  const outOfBudget = answer.stopReason === "step_limit" || answer.stopReason === "timeout";
  if (!outOfBudget || answer.effectUncertain || answer.waitingFor || answer.stoppedByUser) return null;
  const prepared = (answer.cards ?? []).some((c) => (c as { kind?: string }).kind === "write");
  return {
    message: `This is a longer job than a chat answer allows (${answer.stopReason === "timeout" ? "it needed more time" : "it needed more steps"}). Shall I run it in the background as a thread? You can keep chatting while it works.${prepared ? " Plans already prepared stay waiting for your approval." : ""}`,
    text: continueSuggestion(question),
  };
}

const CONTINUE = "Continue in the background: ";
/** The message the "Run in the background" choice sends: the original request, marked for the background. */
/** The whole request, within the copilot's 2000-character limit: a background task works only from this text.
 * Supervised runs DG1/DG2 (19 Nov 2026) were cut at 300 characters and planned the wrong job or asked what was meant. */
export const COPILOT_TEXT_MAX = 2000;
export const continueSuggestion = (text: string) => `${CONTINUE}${text.replace(/\s+/g, " ").trim().slice(0, COPILOT_TEXT_MAX - CONTINUE.length)}`;
/** The task goal for a message: the original request without the background marker. */
export const goalOf = (text: string) => (text.startsWith(CONTINUE) ? text.slice(CONTINUE.length).trim() || text : text);
