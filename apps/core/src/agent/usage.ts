/**
 * Token usage (laksh, 19 Nov 2026: a token consumption panel beside the chat, like the Claude app's context panel).
 * One row per copilot turn that called a model: model calls, tokens in and out, time, outcome, mode, and the task it
 * belonged to. Only counts and ids, never the question or the answer. The Canvas Usage panel reads today's total
 * against the workspace's daily allowance (Admin settings → Agent limits), a breakdown by model, and the recent turns.
 */
import type { Migration } from "@kuber/eventstore";
import { rlsForTables } from "@kuber/identity";
import type { Cell } from "../cell.ts";
import type { ModelCallEvent } from "../copilot/turn-log.ts";

export const USAGE_MIGRATIONS: Migration[] = [{ id: "agent-usage-001", sql: `
CREATE TABLE agent.turn_usage (
 tenant_id TEXT NOT NULL, turn_id TEXT NOT NULL, book_id TEXT NOT NULL, principal TEXT NOT NULL, task_id TEXT,
 mode TEXT NOT NULL, engine TEXT NOT NULL, model TEXT, outcome TEXT NOT NULL,
 model_calls INT NOT NULL, tokens_in BIGINT NOT NULL, tokens_out BIGINT NOT NULL, tools INT NOT NULL, ms INT NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,turn_id));
CREATE INDEX turn_usage_day ON agent.turn_usage(tenant_id,created_at DESC);
` + rlsForTables("agent", ["turn_usage"]) },
// The middleware's own count against the daily allowance after the turn's last model call: it includes tokens it still
// holds for calls whose usage it could not learn (timeouts), so it can be above the sum of the turns.
{ id: "agent-usage-002", sql: `ALTER TABLE agent.turn_usage ADD COLUMN allowance_used BIGINT, ADD COLUMN allowance_limit BIGINT;` },
// Token plan, phase 1 (laksh, 27 Nov 2026): one row per model call, so a task's cost can be traced to the phase of the turn
// (step, revise, check, compose, recompose) and to the part of the prompt that carries it. Sizes and counts only, never
// prompt text. Cache reads and writes are the provider's own figures (zero until prompt caching is switched on).
{ id: "agent-usage-003", sql: `
ALTER TABLE agent.turn_usage ADD COLUMN cache_read BIGINT, ADD COLUMN cache_write BIGINT;
CREATE TABLE agent.call_usage (
 tenant_id TEXT NOT NULL, turn_id TEXT NOT NULL, seq INT NOT NULL, task_id TEXT, book_id TEXT NOT NULL,
 call TEXT NOT NULL, phase TEXT NOT NULL, step INT, model TEXT, ok BOOLEAN NOT NULL, error TEXT,
 tokens_in BIGINT NOT NULL, tokens_out BIGINT NOT NULL, cache_read BIGINT NOT NULL DEFAULT 0, cache_write BIGINT NOT NULL DEFAULT 0,
 lm_calls INT, ms INT NOT NULL, sections JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,turn_id,seq));
CREATE INDEX call_usage_task ON agent.call_usage(tenant_id,task_id,created_at) WHERE task_id IS NOT NULL;
CREATE INDEX call_usage_day ON agent.call_usage(tenant_id,created_at DESC);
` + rlsForTables("agent", ["call_usage"]) }];

export interface TurnUsage {
  tenant: string; turnId: string; book: string; principal: string; taskId: string | null; mode: string; engine: string;
  model: string | null; outcome: string; modelCalls: number; tokensIn: number; tokensOut: number; tools: number; ms: number;
  allowance?: { used: number; limit: number } | null;
  /** Token plan, phase 1: the turn's prompt-cache totals and every model call it made. */
  cacheRead?: number; cacheWrite?: number; calls?: ModelCallEvent[];
}

/** One model call as the per-call usage view returns it (token plan, phase 1). */
export interface CallUsageRow {
  turnId: string; seq: number; taskId: string | null; at: string; call: string; phase: string; step: number | null; model: string | null; ok: boolean; error: string | null;
  tokensIn: number; tokensOut: number; cacheRead: number; cacheWrite: number; lmCalls: number | null; ms: number; sections: Record<string, number> | null;
}

export interface UsageView {
  today: { from: string; tokensIn: number; tokensOut: number; total: number; modelCalls: number; turns: number; allowance: number | null; allowanceSource: "workspace" | "none"; resetsAt: string;
    /** What the allowance is enforced on: the middleware's count after today's latest model call, with tokens it still holds for calls whose usage is unknown. Null before any. */
    counted: { used: number; limit: number; at: string } | null };
  byModel: { model: string; turns: number; modelCalls: number; tokensIn: number; tokensOut: number }[];
  /** Today's tokens per mode: finance (books) and administration (development). */
  byMode: { mode: string; turns: number; modelCalls: number; tokensIn: number; tokensOut: number }[];
  recent: { turnId: string; at: string; mode: string; model: string | null; outcome: string; modelCalls: number; tokensIn: number; tokensOut: number; tools: number; ms: number; task: boolean }[];
}

let budgetWarned = false;
/**
 * KUBER_TASK_TOKEN_BUDGET: the fresh tokens (input not read from the cache, plus output) one task may use over all its
 * segments. Unset, the default, means no limit. A value that is not a positive whole number counts as unset.
 */
export function taskTokenBudget(): number | null {
  const raw = (process.env.KUBER_TASK_TOKEN_BUDGET ?? "").trim();
  if (!raw) return null;
  const n = Number(raw);
  if (Number.isSafeInteger(n) && n > 0) return n;
  if (!budgetWarned) { budgetWarned = true; console.warn("KUBER_TASK_TOKEN_BUDGET must be a positive whole number of tokens; ignoring it"); }
  return null;
}

/** The person's answer to the budget card. Anything else is not an answer to it, and the card is shown again. */
export function budgetAnswer(text: string): "yes" | "no" | "auto" | null {
  return (/^(yes|no|auto)[.!]*$/i.exec(text.trim())?.[1]?.toLowerCase() as "yes" | "no" | "auto" | undefined) ?? null;
}

export class Usage {
  constructor(private readonly cell: Cell) {}

  /** Fresh tokens the recorded model calls of one task have used, over all its segments. */
  async taskFreshTokens(tenant: string, taskId: string): Promise<number> {
    const [row] = await this.cell.store.tenantTx(tenant, (tx) => tx<{ fresh: string | null }[]>`
      SELECT sum(tokens_in - cache_read + tokens_out) AS fresh FROM agent.call_usage WHERE tenant_id=${tenant} AND task_id=${taskId}`);
    return Number(row?.fresh ?? 0);
  }

  /** Record a turn that used a model. A failure to record never breaks the turn. */
  async record(u: TurnUsage): Promise<void> {
    if (!u.modelCalls) return;
    await this.cell.store.tenantTx(u.tenant, async (tx) => {
      const [row] = await tx<{ turn_id: string }[]>`INSERT INTO agent.turn_usage(tenant_id,turn_id,book_id,principal,task_id,mode,engine,model,outcome,model_calls,tokens_in,tokens_out,tools,ms,allowance_used,allowance_limit,cache_read,cache_write)
        VALUES(${u.tenant},${u.turnId},${u.book},${u.principal},${u.taskId},${u.mode},${u.engine.slice(0, 200)},${u.model?.slice(0, 120) ?? null},${u.outcome},${u.modelCalls},${u.tokensIn},${u.tokensOut},${u.tools},${u.ms},${u.allowance?.used ?? null},${u.allowance?.limit ?? null},${u.cacheRead ?? 0},${u.cacheWrite ?? 0})
        ON CONFLICT (tenant_id,turn_id) DO NOTHING RETURNING turn_id`;
      if (!row || !u.calls?.length) return;
      for (const [seq, c] of u.calls.entries()) {
        const phase = c.phase ?? (c.call === "compose" ? "compose" : "step");
        await tx`INSERT INTO agent.call_usage(tenant_id,turn_id,seq,task_id,book_id,call,phase,step,model,ok,error,tokens_in,tokens_out,cache_read,cache_write,lm_calls,ms,sections)
          VALUES(${u.tenant},${u.turnId},${seq},${u.taskId},${u.book},${c.call},${phase},${c.step ?? null},${c.model?.slice(0, 120) ?? null},${c.ok},${c.error?.slice(0, 60) ?? null},
            ${c.tokensIn},${c.tokensOut},${c.cacheRead ?? 0},${c.cacheWrite ?? 0},${c.lmCalls ?? null},${Math.round(c.ms)},${c.sections ? tx.json(c.sections as never) : null})
          ON CONFLICT DO NOTHING`;
      }
    }).catch(() => undefined);
  }

  /** Token plan, phase 1: every model call of a task (or of one turn), in order, with its phase, cache figures and prompt sections. */
  async calls(tenant: string, book: string, by: { taskId?: string; turnId?: string }): Promise<CallUsageRow[]> {
    if (!by.taskId && !by.turnId) return [];
    const rows = await this.cell.store.tenantTx(tenant, (tx) => tx<{ turn_id: string; seq: number; task_id: string | null; created_at: Date; call: string; phase: string; step: number | null; model: string | null; ok: boolean;
      error: string | null; tokens_in: string; tokens_out: string; cache_read: string; cache_write: string; lm_calls: number | null; ms: number; sections: Record<string, number> | string | null }[]>`
      SELECT * FROM agent.call_usage WHERE tenant_id=${tenant} AND book_id=${book}
        AND (${by.taskId ?? null}::text IS NULL OR task_id=${by.taskId ?? null}) AND (${by.turnId ?? null}::text IS NULL OR turn_id=${by.turnId ?? null})
      ORDER BY created_at, turn_id, seq LIMIT 2000`);
    return rows.map((r) => ({ turnId: r.turn_id, seq: r.seq, taskId: r.task_id, at: r.created_at.toISOString(), call: r.call, phase: r.phase, step: r.step, model: r.model, ok: r.ok, error: r.error,
      tokensIn: Number(r.tokens_in), tokensOut: Number(r.tokens_out), cacheRead: Number(r.cache_read), cacheWrite: Number(r.cache_write), lmCalls: r.lm_calls, ms: r.ms,
      sections: typeof r.sections === "string" ? JSON.parse(r.sections) as Record<string, number> : r.sections }));
  }

  /** Today's usage for the workspace (UTC day, as the allowance counts it), by model, and this person's recent turns in the book. */
  async view(tenant: string, book: string, principal: string, now = new Date()): Promise<UsageView> {
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const resets = new Date(from.getTime() + 86_400_000);
    const settings = await this.cell.identity.adminSettings(tenant).catch(() => null);
    const set = (settings as { agentTokensPerDay?: number | null } | null)?.agentTokensPerDay ?? null;
    return this.cell.store.tenantTx(tenant, async (tx) => {
      const [t] = await tx<{ tin: string | null; tout: string | null; calls: string | null; turns: string }[]>`
        SELECT sum(tokens_in) tin, sum(tokens_out) tout, sum(model_calls) calls, count(*) turns FROM agent.turn_usage WHERE tenant_id=${tenant} AND created_at >= ${from}`;
      const models = await tx<{ model: string | null; turns: string; calls: string; tin: string; tout: string }[]>`
        SELECT model, count(*) turns, sum(model_calls) calls, sum(tokens_in) tin, sum(tokens_out) tout FROM agent.turn_usage
        WHERE tenant_id=${tenant} AND created_at >= ${from} GROUP BY model ORDER BY sum(tokens_in)+sum(tokens_out) DESC`;
      const modes = await tx<{ mode: string; turns: string; calls: string; tin: string; tout: string }[]>`
        SELECT mode, count(*) turns, sum(model_calls) calls, sum(tokens_in) tin, sum(tokens_out) tout FROM agent.turn_usage
        WHERE tenant_id=${tenant} AND created_at >= ${from} GROUP BY mode ORDER BY mode`;
      const recent = await tx<{ turn_id: string; created_at: Date; mode: string; model: string | null; outcome: string; model_calls: number; tokens_in: string; tokens_out: string; tools: number; ms: number; task_id: string | null }[]>`
        SELECT turn_id, created_at, mode, model, outcome, model_calls, tokens_in, tokens_out, tools, ms, task_id FROM agent.turn_usage
        WHERE tenant_id=${tenant} AND book_id=${book} AND principal=${principal} ORDER BY created_at DESC LIMIT 20`;
      const [c] = await tx<{ used: string; lim: string; at: Date }[]>`
        SELECT allowance_used used, allowance_limit lim, created_at at FROM agent.turn_usage
        WHERE tenant_id=${tenant} AND created_at >= ${from} AND allowance_used IS NOT NULL ORDER BY created_at DESC LIMIT 1`;
      const tin = Number(t?.tin ?? 0), tout = Number(t?.tout ?? 0);
      return {
        today: { from: from.toISOString(), tokensIn: tin, tokensOut: tout, total: tin + tout, modelCalls: Number(t?.calls ?? 0), turns: Number(t?.turns ?? 0),
          allowance: set, allowanceSource: set ? "workspace" : "none", resetsAt: resets.toISOString(),
          counted: c ? { used: Number(c.used), limit: Number(c.lim), at: c.at.toISOString() } : null },
        byModel: models.map((m) => ({ model: m.model ?? "unknown", turns: Number(m.turns), modelCalls: Number(m.calls), tokensIn: Number(m.tin), tokensOut: Number(m.tout) })),
        byMode: modes.map((m) => ({ mode: m.mode, turns: Number(m.turns), modelCalls: Number(m.calls), tokensIn: Number(m.tin), tokensOut: Number(m.tout) })),
        recent: recent.map((r) => ({ turnId: r.turn_id, at: r.created_at.toISOString(), mode: r.mode, model: r.model, outcome: r.outcome, modelCalls: r.model_calls,
          tokensIn: Number(r.tokens_in), tokensOut: Number(r.tokens_out), tools: r.tools, ms: r.ms, task: !!r.task_id })),
      };
    });
  }
}
