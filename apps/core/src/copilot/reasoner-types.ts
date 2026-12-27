/**
 * The Reasoner: the model steps of the copilot's bounded loop (AAWDS L2, reactive), behind an
 * interface so the TypeScript core never calls a model directly (design section 7.1). The core keeps
 * the loop, the step bound, the timeout and every tool call; a Reasoner only proposes the next step
 * and composes the reply from tool outputs.
 *
 * Implementations live in reasoner.ts (ws5/agent-mw): MiddlewareReasoner (default, the Python DSPy
 * service), DirectAnthropicReasoner (tests and development only) and reasonerFromEnv(). This file
 * holds only the types they share with the core; `llmReasoner` adapts a legacy LlmProvider.
 */
import type { Block, LlmProvider, Message } from "./provider.ts";
import type { ModelTier } from "../agent/model-tiers.ts";

export interface ReasonerTool { name: string; description: string; inputSchema: Record<string, unknown> }
export interface ReasonerHistoryItem { role: "user" | "assistant"; text: string }
/** One completed step: the tool called, its arguments and the (screened) output the model may see. */
export interface ReasonerStep { tool: string; args: Record<string, unknown>; output: string; ok: boolean;
  /** The middleware refused the call's form, so nothing ran: not an approach that was tried (never sent to the model). */
  refused?: true }
export interface ReasonerPrompt { id: string; version: string; hash: string; text: string }

export interface NextStepRequest {
  turnId: string;
  system: ReasonerPrompt;
  question: string;
  history: ReasonerHistoryItem[];
  tools: ReasonerTool[];
  steps: ReasonerStep[];
  context: { tenant: string; book: string; today: string };
  /** Steps left including this one (the core's bound). */
  remaining: number;
  /** The agent's mandate: who it works for, their role, authority and duties (identity facts, binding). */
  mandate?: string;
  /** AGT-30: the model tier for this call (the deployment maps tiers to models; a request never names one). */
  tier?: ModelTier;
  /** Token plan, phase 1: which part of the turn makes this call (the main loop, a revision after a failed check, the checker). Never sent to the model; ACTG WP4 sends it to the middleware, where it sets the call's output limit. */
  phase?: CallPhase;
  /** ACTG follow-up (28 Nov 2026): on a check call, run it under the governed checker prompt (`system`) in the middleware too. */
  checkerPrompt?: boolean;
}
/** The part of a turn a model call belongs to, so its cost can be attributed (token plan, phase 1, 27 Nov 2026). */
export type CallPhase = "step" | "revise" | "check" | "compose" | "recompose";
export type NextStep =
  | { action: "tool"; tool: string; args: Record<string, unknown> }
  /** AGT-27: 2 to 4 independent read-only calls the core runs at once. */
  | { action: "tools"; calls: { tool: string; args: Record<string, unknown> }[] }
  | { action: "final"; draft: string; status?:"complete"|"blocked" };
/** What one model call used, when the reasoner knows (turn log, 19 Nov 2026). */
export interface ModelUsage { model: string; tokensIn: number; tokensOut: number; ms: number; allowance?: { used: number; limit: number };
  /** Token plan, phase 1: prompt-cache reads and writes, the provider calls behind this one (an adapter retry adds one), and the size in characters of each part of the prompt. */
  cacheRead?: number; cacheWrite?: number; lmCalls?: number; sections?: Record<string, number>;
  /** Why each reply the middleware could not read was unreadable: positions and field names, never the reply (12 Dec 2026). */
  unreadable?: string[] }
/** A step as the reasoner returns it, with the model that served it when the reasoner knows (AGT-30). */
/** `prompt`: the governed prompt the middleware ran a check call under, when it reported one (ACTG follow-up, 28 Nov 2026). */
export type NextStepResult = NextStep & { model?: string; usage?: ModelUsage; prompt?: { id: string; version: string; sha256: string } };

export interface ComposeRequest {
  turnId: string;
  system: ReasonerPrompt;
  question: string;
  history: ReasonerHistoryItem[];
  steps: ReasonerStep[];
  context: { tenant: string; book: string; today: string };
  /** The model's final draft, when the loop ended with one. */
  draft?: string;
  tier?: ModelTier;
  /** Why the loop ended without a final step, e.g. "step_limit". */
  stopped?: string;
  /** Token plan, phase 1: "recompose" for the rewrite after a failed figure check. ACTG WP4: also sets the call's output limit in the middleware. */
  phase?: CallPhase;
}

export interface Reasoner {
  readonly name: string;
  nextStep(req: NextStepRequest, signal?: AbortSignal): Promise<NextStepResult>;
  compose(req: ComposeRequest, signal?: AbortSignal): Promise<{ reply: string; usage?: ModelUsage }>;
  /** Compiled artifacts this reasoner runs with (id, version, hash), for the turn record. */
  artifacts?(): { id: string; version: string; hash: string }[];
}

export const isReasoner = (x: unknown): x is Reasoner => !!x && typeof (x as Reasoner).nextStep === "function" && typeof (x as Reasoner).compose === "function";

/**
 * A Reasoner over a legacy LlmProvider (the Anthropic tool-use API), for development and existing
 * tests. It rebuilds the conversation from the steps each time and takes the first tool call of a
 * turn; compose returns the model's final draft unchanged (no second model call).
 */
export function llmReasoner(provider: LlmProvider): Reasoner {
  return {
    name: provider.name,
    async nextStep(req, signal) {
      const messages: Message[] = [...req.history.map((h) => ({ role: h.role, content: h.text })), { role: "user", content: req.question }];
      req.steps.forEach((s, i) => {
        messages.push({ role: "assistant", content: [{ type: "tool_use", id: `s${i}`, name: s.tool, input: s.args }] });
        messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `s${i}`, content: s.output, is_error: !s.ok }] });
      });
      const turn = await provider.turn(req.system.text, messages, req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })), signal, req.tier);
      const model = provider.modelFor?.(req.tier);
      const step = (x: NextStep): NextStepResult => (model ? { ...x, model } : x);
      const uses = turn.content.filter((b): b is Extract<Block, { type: "tool_use" }> => b.type === "tool_use");
      // Several tool calls in one model turn are independent by construction: the core runs them together (reads only).
      if (turn.stop === "tool_use" && uses.length > 1) return step({ action: "tools", calls: uses.slice(0, 4).map((u) => ({ tool: u.name, args: u.input ?? {} })) });
      if (turn.stop === "tool_use" && uses[0]) return step({ action: "tool", tool: uses[0].name, args: uses[0].input ?? {} });
      return step({ action: "final", draft: turn.content.filter((b): b is Extract<Block, { type: "text" }> => b.type === "text").map((b) => b.text).join("\n").trim() });
    },
    async compose(req) { return { reply: req.draft ?? "" }; },
  };
}
