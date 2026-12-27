/**
 * AGT-37: a passing model failure does not end the agent's work.
 *
 * A model step that fails for a reason that usually clears on its own (the provider or the middleware timed out,
 * a 429 rate limit that is not the daily token budget, a provider 5xx, a dropped connection, an answer that did
 * not match the contract) is tried again with a growing backoff, a bounded number of times, inside the turn's own
 * deadline. Nothing ran when a model step fails, so trying it again repeats no effect. Failures that need a
 * person (billing, processing approval, no model configured, a refused signature) are not retried.
 *
 * This mirrors the reference harness's rule for transient provider failures (three tries, growing backoff, then
 * "go on" from where the work stopped) inside the copilot loop.
 */
import type { ComposeRequest, NextStepRequest, NextStepResult, Reasoner } from "./reasoner-types.ts";

export const TRANSIENT_TRIES = 3;
/** ACTG WP5: an answer that did not match the contract gets one repair (the middleware already tried its own). */
export const FORMAT_TRIES = 2;
const BACKOFF_MS = [1_500, 4_000, 8_000];
/** ACTG WP5: each wait is spread by ±25% so many tasks hit by one outage do not retry in step. */
const JITTER = 0.25;
export const jittered = (ms: number, rand: () => number = Math.random) => Math.max(0, Math.round(ms * (1 - JITTER + 2 * JITTER * rand())));

/** True when a model step failed for a passing reason (see the module comment). */
export function transientModelFailure(error: unknown): boolean {
  const e = error as { kind?: string; detail?: { code?: string; status?: number }; name?: string } | null;
  if (!e || e.name === "AbortError") return false;
  const code = e.detail?.code ?? "";
  switch (e.kind) {
    // ACTG WP4: a reply cut off at its output limit is cut off again if retried unchanged.
    case "model_error": return code !== "output_truncated";
    case "timeout": case "network": case "bad_response": return true;
    case "rate_limited": return !/budget|daily|tokens?/i.test(code);
    case "unavailable": return code === "budget_store_unavailable" || (e.detail?.status ?? 0) >= 500 && !/billing|not_configured|not_approved|auth|checker_prompt/i.test(code);
    default: return false;
  }
}

export type RetryNotice = { attempt: number; of: number; reason: string; waitMs: number };

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const t = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
  const stop = () => { clearTimeout(t); reject(signal!.reason); };
  signal?.addEventListener("abort", stop, { once: true });
});

/**
 * Wrap a reasoner so each model step is retried on a passing failure. `deadline` (epoch ms) bounds the waits: a
 * retry that could not start before the deadline is not attempted and the original error is thrown.
 */
export function resilientReasoner(inner: Reasoner, opts: { onRetry?: (n: RetryNotice) => void; deadline?: () => number; tries?: number; backoffMs?: number[]; rand?: () => number } = {}): Reasoner {
  const backoff = opts.backoffMs ?? BACKOFF_MS;
  async function attempt<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    for (let k = 0; ; k++) {
      try { return await run(); }
      catch (error) {
        const tries = (error as { kind?: string } | null)?.kind === "bad_response" ? Math.min(FORMAT_TRIES, opts.tries ?? FORMAT_TRIES) : opts.tries ?? TRANSIENT_TRIES;
        if (signal?.aborted || k >= tries - 1 || !transientModelFailure(error)) throw error;
        const waitMs = jittered(backoff[Math.min(k, backoff.length - 1)]!, opts.rand);
        if (opts.deadline && Date.now() + waitMs + 2_000 > opts.deadline()) throw error;
        const reason = (error as { detail?: { code?: string }; kind?: string }).detail?.code ?? (error as { kind?: string }).kind ?? "error";
        try { opts.onRetry?.({ attempt: k + 2, of: tries, reason, waitMs }); } catch { /* a listener never breaks the turn */ }
        await sleep(waitMs, signal);
      }
    }
  }
  return {
    name: inner.name,
    nextStep: (req: NextStepRequest, signal?: AbortSignal): Promise<NextStepResult> => attempt(() => inner.nextStep(req, signal), signal),
    compose: (req: ComposeRequest, signal?: AbortSignal) => attempt(() => inner.compose(req, signal), signal),
    ...(inner.artifacts ? { artifacts: () => inner.artifacts!() } : {}),
  };
}
