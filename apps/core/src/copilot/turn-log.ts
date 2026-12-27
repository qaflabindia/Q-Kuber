/**
 * Turn log (laksh, 19 Nov 2026: "log all the backend steps, otherwise how do you debug"): one JSON line on stdout per
 * backend step of a copilot turn, all sharing the turn id, so a turn can be followed end to end with
 * `docker logs kuber-core-1 | grep <turn>` and summed per tool, model call or outcome.
 *
 *   route     how the request was routed (rules read, rules op, model loop, help, refusal) and which tools the rules chose
 *   model     each model call: next_step or compose, its phase (step, revise, check, compose, recompose), the model, tokens
 *             in and out, prompt-cache reads and writes, provider calls, characters per part of the prompt, milliseconds
 *             and the step number (token plan, phase 1, 27 Nov 2026)
 *   tool      each tool call: started, ok, failed or refused, with milliseconds and the step number
 *   turn      the end: outcome, engine, steps, tool and model call counts, total tokens and milliseconds
 *
 * A model call the middleware refused (arguments that miss the tool's schema, a tool outside the catalogue, a malformed
 * decision) also carries the tool the model named and the schema problem ("where and why, never the offending value"),
 * so "args_invalid" can be traced to a tool and a field (laksh, 12 Dec 2026: the log said only the code).
 *
 * Never logged: the question, tool arguments or outputs, amounts, names or replies. Those are sealed in the
 * database; the log carries only ids, tool and model names, counts, times and outcomes. KUBER_TURN_LOG=off turns it off.
 */
import type { CallPhase, ComposeRequest, ModelUsage, NextStepRequest, NextStepResult, Reasoner } from "./reasoner-types.ts";

import type { ReasonerMeta } from "./reasoner.ts";
import { usageOf } from "./reasoner-bridge.ts";

export type TurnLogEvent =
  | { kind: "route"; path: string; tools?: string[]; mode: string; budget: string }
  | { kind: "model"; call: "next_step" | "compose"; phase?: CallPhase; model: string; tokensIn: number; tokensOut: number; ms: number; step?: number; ok: boolean; error?: string;
      /** For a refused tool call: the tool the model named, and where its arguments missed the schema (never a value). */
      tool?: string; why?: string;
      /** Why each reply the middleware could not read was unreadable (also on a call that succeeded after a correction). */
      unreadable?: string[];
      cacheRead?: number; cacheWrite?: number; lmCalls?: number; sections?: Record<string, number> }
  | { kind: "tool"; tool: string; status: "started" | "ok" | "failed" | "refused"; ms?: number; step?: number; reversibility?: string }
  | { kind: "grounding"; ok: boolean; ungrounded: number; revised: boolean }
  | { kind: "turn"; outcome: string; engine: string; steps: number; tools: number; toolFailures: number; modelCalls: number; tokensIn: number; tokensOut: number; ms: number };

export interface TurnLog {
  readonly turnId: string;
  log(e: TurnLogEvent): void;
  /** Totals so far, for the closing "turn" line. */
  totals(): { modelCalls: number; tokensIn: number; tokensOut: number; cacheRead: number; cacheWrite: number; model: string | null; allowance: { used: number; limit: number } | null };
  /** Every model call of the turn in order, for the per-call usage rows (token plan, phase 1). */
  calls(): ModelCallEvent[];
  /** The middleware's latest count against the daily allowance, from a model call's usage. */
  allowance(a: { used: number; limit: number }): void;
}

export type ModelCallEvent = Extract<TurnLogEvent, { kind: "model" }>;

const enabled = () => (process.env.KUBER_TURN_LOG ?? "on").toLowerCase() !== "off";

export function turnLog(ctx: { turnId: string; tenant: string; book: string; sessionId?: string | null }, write: (line: string) => void = (l) => process.stdout.write(l + "\n")): TurnLog {
  let modelCalls = 0, tokensIn = 0, tokensOut = 0, cacheRead = 0, cacheWrite = 0, model: string | null = null, allowance: { used: number; limit: number } | null = null;
  const calls: ModelCallEvent[] = [];
  return {
    turnId: ctx.turnId,
    log(e) {
      if (e.kind === "model") {
        modelCalls++; tokensIn += e.tokensIn; tokensOut += e.tokensOut; cacheRead += e.cacheRead ?? 0; cacheWrite += e.cacheWrite ?? 0;
        if (e.ok && e.tokensIn) model = e.model;
        if (calls.length < 500) calls.push(e);
      }
      if (!enabled()) return;
      try { write(JSON.stringify({ ts: new Date().toISOString(), svc: "core", log: "turn", turn: ctx.turnId, tenant: ctx.tenant, book: ctx.book, ...(ctx.sessionId ? { task: ctx.sessionId } : {}), ...e })); }
      catch { /* logging never breaks a turn */ }
    },
    totals: () => ({ modelCalls, tokensIn, tokensOut, cacheRead, cacheWrite, model, allowance }),
    calls: () => [...calls],
    allowance(a) { allowance = a; },
  };
}

/** Refusal codes whose message names a tool and a schema path only, never a figure, name or other value. */
const SAFE_REFUSALS: ReadonlySet<string> = new Set(["args_invalid", "tool_not_in_catalogue", "malformed_output", "forbidden_tool", "zte_schema_only"]);

/** The tool and the schema problem of a refused call, for the failed model-call line. Nothing else from the error. */
export function refusalDetail(e: unknown, code: string): { tool?: string; why?: string } {
  if (!SAFE_REFUSALS.has(code)) return {};
  const d = (e as { detail?: { body?: { tool?: unknown } } } | null)?.detail;
  const tool = typeof d?.body?.tool === "string" ? d.body.tool.slice(0, 64) : undefined;
  const why = e instanceof Error ? e.message.replace(/^agent middleware \d+ \w+: /, "").slice(0, 240) : undefined;
  return { ...(tool ? { tool } : {}), ...(why ? { why } : {}) };
}

/**
 * A reasoner that logs every model call (and reports it to the turn's progress listener) with the usage the
 * reasoner returns. A reasoner that reports no usage is logged with zero tokens and its measured time.
 */
export function meteredReasoner(inner: Reasoner, tl: TurnLog, step: () => number | undefined, onUsage?: (call: "next_step" | "compose", u: ModelUsage) => void): Reasoner {
  async function metered<T extends { usage?: ModelUsage; model?: string }>(call: "next_step" | "compose", phase: CallPhase, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const t0 = Date.now(), s = step();
    try {
      const r = await run();
      const u: ModelUsage = r.usage ?? { model: r.model ?? inner.name, tokensIn: 0, tokensOut: 0, ms: Date.now() - t0 };
      tl.log({ kind: "model", call, phase, model: u.model, tokensIn: u.tokensIn, tokensOut: u.tokensOut, ms: u.ms, ...(s ? { step: s } : {}), ok: true,
        ...(u.cacheRead != null ? { cacheRead: u.cacheRead } : {}), ...(u.cacheWrite != null ? { cacheWrite: u.cacheWrite } : {}),
        ...(u.lmCalls != null ? { lmCalls: u.lmCalls } : {}), ...(u.sections ? { sections: u.sections } : {}), ...(u.unreadable ? { unreadable: u.unreadable } : {}) });
      if (u.allowance) tl.allowance(u.allowance);
      try { onUsage?.(call, u); } catch { /* a listener never breaks the turn */ }
      return r;
    } catch (e) {
      // A call cut off by the turn's time limit or a person's stop is "aborted", not a network or model failure.
      const code = signal?.aborted ? "aborted" : (e as { detail?: { code?: string }; kind?: string }).detail?.code ?? (e as { kind?: string }).kind ?? "error";
      // A refused call was still paid for: the middleware reports what it used, and it counts like any other call.
      const meta = signal?.aborted ? undefined : (e as { detail?: { meta?: ReasonerMeta } }).detail?.meta, u = meta ? usageOf(meta) : undefined;
      tl.log({ kind: "model", call, phase, model: u?.model ?? inner.name, tokensIn: u?.tokensIn ?? 0, tokensOut: u?.tokensOut ?? 0, ms: Date.now() - t0, ...(s ? { step: s } : {}), ok: false, error: String(code).slice(0, 60), ...refusalDetail(e, String(code)),
        ...(u?.cacheRead != null ? { cacheRead: u.cacheRead } : {}), ...(u?.cacheWrite != null ? { cacheWrite: u.cacheWrite } : {}), ...(u?.lmCalls != null ? { lmCalls: u.lmCalls } : {}), ...(u?.unreadable ? { unreadable: u.unreadable } : {}) });
      if (u?.allowance) tl.allowance(u.allowance);
      throw e;
    }
  }
  return {
    name: inner.name,
    nextStep: (req: NextStepRequest, signal?: AbortSignal): Promise<NextStepResult> => metered("next_step", req.phase ?? "step", () => inner.nextStep(req, signal), signal),
    compose: (req: ComposeRequest, signal?: AbortSignal) => metered("compose", req.phase ?? "compose", () => inner.compose(req, signal), signal),
    ...(inner.artifacts ? { artifacts: () => inner.artifacts!() } : {}),
  };
}
