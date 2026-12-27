/**
 * Agent governance, slice G1 (laksh, 17 Dec 2026): a turn runs under a budget with several dimensions, not a bare step
 * count, and says honestly what its limits are. Pure: no database, no model, no clock of its own.
 *
 * Off unless KUBER_GOV_BUDGET=1, so nothing changes for anyone until it is switched on. Later slices (a model-estimated plan
 * clamped to this ceiling, reserve/commit/release against the workspace allowance, durable chat checkpoints) build on
 * TurnBudget; see supervision/2026-12-17/agent-governance/G1.md.
 */
import { createHash } from "node:crypto";

/** On only when KUBER_GOV_BUDGET=1. (The ACTG flags are on unless set to 0; this one is the opposite on purpose.) */
export const govFlag = (): boolean => (process.env.KUBER_GOV_BUDGET ?? "0").trim() === "1";

export type BudgetDimension = "steps" | "time" | "tokens";

export interface BudgetLimits {
  /** The ceiling on model decisions in this turn. */
  steps: number;
  /** The turn's deadline (epoch ms). */
  deadline: number;
  /** An optional ceiling on model tokens (in + out) this turn may spend. Absent means no turn-level token ceiling. */
  tokens?: number;
}

/** What one turn may spend and has spent. The first dimension to run out ends the turn. */
export class TurnBudget {
  private stepsUsed = 0;
  private tokensUsed = 0;
  constructor(readonly limits: BudgetLimits, private readonly now: () => number = Date.now) {}

  /** A model decision is about to be taken. */
  step(): void { this.stepsUsed++; }
  /** The model reported its usage for a call. Unreadable numbers count as nothing, never as a negative. */
  spend(usage?: { tokensIn?: number; tokensOut?: number }): void {
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
    this.tokensUsed += n(usage?.tokensIn) + n(usage?.tokensOut);
  }

  get steps(): number { return this.stepsUsed; }
  get tokens(): number { return this.tokensUsed; }
  get msLeft(): number { return Math.max(0, this.limits.deadline - this.now()); }

  /** The dimension that has run out, if any, checked before the next decision. */
  tripped(): BudgetDimension | null {
    if (this.stepsUsed >= this.limits.steps) return "steps";
    if (this.msLeft <= 0) return "time";
    if (this.limits.tokens !== undefined && this.tokensUsed >= this.limits.tokens) return "tokens";
    return null;
  }
}

/** The progress line for a step. */
export function stepLabel(step: number): string {
  // The cap is a safety ceiling, not a plan: the model decides each step and when to answer, so no total is shown.
  return `Deciding the next step (step ${step})`;
}

/** Why a turn stopped on a budget dimension, in the words shown to the person. */
export function tripText(d: BudgetDimension, limits: BudgetLimits): string {
  if (d === "steps") return `this answer used its ${limits.steps} steps`;
  if (d === "time") return "this answer ran out of time";
  return `this answer used its model-token budget (${limits.tokens})`;
}

const digest = (v: unknown): string => createHash("sha256").update(JSON.stringify(v ?? null)).digest("hex").slice(0, 16);
interface Done { tool: string; args: unknown; output: string; ok: boolean }

/**
 * True when the last two steps are the same successful call with the same result: nothing new came back, so a third
 * identical read cannot help. Different arguments or a changed result is progress.
 */
export function noNewEvidence(steps: readonly Done[]): boolean {
  if (steps.length < 2) return false;
  const a = steps[steps.length - 1]!, b = steps[steps.length - 2]!;
  return a.ok && b.ok && a.tool === b.tool && digest(a.args) === digest(b.args) && digest(a.output) === digest(b.output);
}

export const NO_NEW_EVIDENCE_NOTE = "You have now made the same call twice and it returned the same result. Another identical call cannot add anything. Answer from what you have, or take a different step.";
