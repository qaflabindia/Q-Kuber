/**
 * Bridge between the copilot loop's Reasoner contract (reasoner-types.ts, one request object per step)
 * and the middleware client (reasoner.ts, context + input, returns meta). The TypeScript core keeps the
 * loop, tools and governance; the Python middleware only proposes the next step and composes the reply
 * (agent design 7.1). The middleware's compiled DSPy program carries its own approved instructions, so the
 * core's system prompt is not sent on this path; both are hash-locked in agent/prompts.lock.json. A check call (ACTG
 * follow-up, 28 Nov 2026) names the checker prompt it runs under by id, version and hash; the middleware loads its own
 * locked copy, so the prompt text never travels with the request.
 */
import type { ComposeRequest, ModelUsage, NextStepRequest, NextStepResult, Reasoner as CoreReasoner } from "./reasoner-types.ts";
import { ReasonerError, type Reasoner as MwReasoner, type ReasonerMeta } from "./reasoner.ts";
import { RUNTIME_TOOLS } from "../agent/runtime-tools.ts";

/** What a refused call used, from its error: it was paid for, so it counts (12 Dec 2026; it was logged as 0 tokens). */
export const usageOf = (m: ReasonerMeta): ModelUsage => ({ model: m.model, tokensIn: m.tokensIn, tokensOut: m.tokensOut, ms: m.ms, ...allowance(m), ...extra(m) });
/** The middleware's day count against the allowance, when its answer carried one. */
const allowance = (m: ReasonerMeta) => m.dayTokens != null && m.dayLimit ? { allowance: { used: m.dayTokens, limit: m.dayLimit } } : {};
/** Token plan, phase 1: what the middleware reports about the call beyond tokens (cache, provider calls, prompt sections). */
const extra = (m: ReasonerMeta) => ({ ...(m.cacheRead != null ? { cacheRead: m.cacheRead } : {}), ...(m.cacheWrite != null ? { cacheWrite: m.cacheWrite } : {}),
  ...(m.lmCalls != null ? { lmCalls: m.lmCalls } : {}), ...(m.sections ? { sections: m.sections } : {}), ...(m.unreadable?.length ? { unreadable: m.unreadable } : {}) });

export function bridgeReasoner(mw: MwReasoner, principal = "agent:copilot"): CoreReasoner {
  const seen = new Map<string, { id: string; version: string; hash: string }>();
  const note = (m: ReasonerMeta) => {
    if (m.artifactId && m.artifactHash) seen.set(m.artifactId, { id: m.artifactId, version: m.program, hash: m.artifactHash });
  };
  return {
    name: mw.name,
    async nextStep(req: NextStepRequest, signal?: AbortSignal): Promise<NextStepResult> {
      const r = await mw.nextStep({ tenant: req.context.tenant, principal, signal }, {
        request: req.question,
        history: req.history,
        catalogue: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })),
        priorSteps: req.steps.map((s) => ({ tool: s.tool, args: s.args, output: s.output })),
        ...(req.mandate ? { mandate: req.mandate } : {}), ...(req.tier ? { tier: req.tier } : {}), phase: req.phase ?? "step",
        ...(req.checkerPrompt && req.phase === "check" ? { checkerPrompt: { id: req.system.id, version: req.system.version, sha256: req.system.hash, book: req.context.book, today: req.context.today } } : {}),
      });
      note(r.meta);
      const model = r.meta.model, usage = usageOf(r.meta);
      const prompt = r.meta.prompt ? { prompt: r.meta.prompt } : {};
      return r.action === "tool" ? { action: "tool", tool: r.tool, args: r.args, model, usage, ...prompt } : r.action === "tools" ? { action: "tools", calls: r.calls, model, usage, ...prompt } : { action: "final", draft: r.draft, model, usage, ...prompt };
    },
    async compose(req: ComposeRequest, signal?: AbortSignal): Promise<{ reply: string; usage?: ModelUsage }> {
      try {
        const r = await mw.compose({ tenant: req.context.tenant, principal, signal }, {
          request: req.question.slice(0, 4000), toolOutputs: req.steps.filter((s) => s.ok && !RUNTIME_TOOLS.has(s.tool)).slice(-16).map((s) => ({ tool: s.tool, output: s.output })), draft: req.draft ?? null, ...(req.tier ? { tier: req.tier } : {}), phase: req.phase === "recompose" ? "recompose" : req.phase === "revise" ? "revise" : "compose",
        });
        note(r.meta);
        return { reply: r.answer, usage: usageOf(r.meta) };
      } catch (e) {
        // The middleware refused its own draft (e.g. ungrounded figures): hand the core the loop's draft,
        // and the core's grounding check (authoritative) decides whether it may be shown.
        if (e instanceof ReasonerError && e.kind === "rejected") return { reply: req.draft ?? "" };
        throw e;
      }
    },
    artifacts: () => [...seen.values()],
  };
}
