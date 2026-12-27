/**
 * The checker pass (AGT-18): an independent check of a finished task segment before the Orchestrator
 * may call it complete. It is a result check, not an approval: approving plans stays with people.
 *
 *   1. Rules (always): every plan step is done or skipped; the agent did not report itself blocked;
 *      every plan it prepared still exists as proposed (not stale, discarded or blocked) with the
 *      hash it was shown with; the answer's figures passed the grounding check.
 *   2. Model (task and job budgets, when a reasoner is available): a separate segment under the
 *      governed checker prompt, with read-only tools only and a small step budget, reads the books
 *      again against the brief's done-checks and answers PASS or FAIL with findings. It starts
 *      without the maker's reasoning: it sees the goal, the brief, the answer and which tools ran.
 *
 * A failed check blocks the task with the findings; the person decides what happens next.
 */
import type { Plan } from "@kuber/ops";
import type { Cell } from "../cell.ts";
import type { TaskPlan } from "./runtime-tools.ts";

export const CHECKER_STEPS = 6;
export interface CheckResult {
  verdict: "pass" | "fail";
  /** Who checked: rules only, or rules and an independent model segment. */
  by: "rules" | "rules+model";
  findings: string[];
  /** Why the model segment did not run or did not decide, when it did not. */
  note?: string;
  /** ACTG WP2: each finding typed, in the same order as `findings`. */
  outcomes?: CheckOutcome[];
  /** ACTG WP1: what the result cannot cover, stated with it (a valid answer with a limit, not a failure). */
  limitations?: string[];
}

/**
 * ACTG WP2 (laksh approved, 27 Nov 2026): typed check outcomes (ACTG plan section 4.4). Only an actionable finding sends
 * the task back to the agent (a revision or another round); the others end the task with the finding for a person.
 * The 27 Nov benchmark's bank-rec task ran three rounds asking for a statement no agent step could supply.
 */
export type CheckStatus = "DATA_UNAVAILABLE" | "DATA_STALE" | "EVIDENCE_MISSING" | "COMPUTATION_ERROR" | "CONFIGURATION_ERROR" | "JUDGEMENT_REQUIRED"
  | "APPROVAL_REQUIRED" | "POLICY_DENIED" | "NO_PROGRESS" | "BUDGET_EXCEEDED" | "SYSTEM_ERROR";
export interface CheckOutcome { status: CheckStatus; ruleId: string; reasonCode: string; actionable: boolean; text: string }
export const outcome = (status: CheckStatus, ruleId: string, reasonCode: string, actionable: boolean, text: string): CheckOutcome => ({ status, ruleId, reasonCode, actionable, text });
/** ACTG flags: on unless set to 0 (KUBER_ACTG_BANKREC_INTENT, KUBER_ACTG_TYPED_CHECKS, KUBER_ACTG_NO_PROGRESS). */
export const actgFlag = (name: "KUBER_ACTG_BANKREC_INTENT" | "KUBER_ACTG_TYPED_CHECKS" | "KUBER_ACTG_NO_PROGRESS" | "KUBER_ACTG_ANSWER_RESERVE" | "KUBER_ACTG_CHECKER_PROMPT") => (process.env[name] ?? "1").trim() !== "0";
/** Whether a failed check may send the task back to the agent. With KUBER_ACTG_TYPED_CHECKS=0 every finding may, as before. */
export function retryable(check: CheckResult): boolean {
  if (check.verdict !== "fail" || check.outcomes?.some((o) => o.status === "NO_PROGRESS")) return false;
  if (!actgFlag("KUBER_ACTG_TYPED_CHECKS") || !check.outcomes?.length) return true;
  return check.outcomes.some((o) => o.actionable);
}

/** ACTG WP3: the check failed exactly as an earlier round's did with nothing new to look at, so the task stops for a person. */
export const NO_PROGRESS_TEXT = "The same check failed again with nothing new since the last round (the same books, the same calls and the same findings), so the task stops here for you.";
export function noProgress(check: CheckResult): CheckResult {
  return { ...check, findings: [...check.findings, NO_PROGRESS_TEXT],
    outcomes: [...(check.outcomes ?? []).map((o) => ({ ...o, actionable: false })), outcome("NO_PROGRESS", "no_progress@1", "REPEATED_FAILURE", false, NO_PROGRESS_TEXT)] };
}

/** Rule-check findings, typed. Only the checks' own failures cannot be fixed by the agent. */
export function ruleOutcomes(findings: string[]): CheckOutcome[] {
  return findings.map((f) => /could not run/.test(f) ? outcome("SYSTEM_ERROR", "rules", "CHECK_FAILED", false, f)
    : /^The agent reported that it is blocked/.test(f) ? outcome("JUDGEMENT_REQUIRED", "rules.completion", "AGENT_BLOCKED", true, f)
    : /could not be traced to the books/.test(f) ? outcome("EVIDENCE_MISSING", "rules.grounding", "UNGROUNDED_FIGURES", true, f)
    : /^Plan step/.test(f) ? outcome("JUDGEMENT_REQUIRED", "rules.plan", "STEP_OPEN", true, f)
    : /^Prepared plan/.test(f) ? outcome("JUDGEMENT_REQUIRED", "rules.prepared_plan", "PLAN_CHANGED", true, f)
    : outcome("JUDGEMENT_REQUIRED", "rules", "OTHER", true, f));
}

/** Rule checks over the segment's own record. Pure except for re-reading the prepared plans. */
export async function ruleChecks(cell: Cell, tenant: string, input: { plan?: TaskPlan; cards: Plan[]; completion?: "complete" | "blocked"; groundingOk: boolean }): Promise<string[]> {
  const findings: string[] = [];
  if (input.completion === "blocked") findings.push("The agent reported that it is blocked.");
  if (!input.groundingOk) findings.push("Some figures in the answer could not be traced to the books.");
  input.plan?.steps.forEach((step, i) => {
    if (step.status !== "done" && step.status !== "skipped") findings.push(`Plan step ${i + 1} "${step.title}" is ${step.status.replace("_", " ")}.`);
  });
  for (const card of input.cards.filter((c) => c.kind === "write")) {
    let now: Plan;
    try { now = await cell.ops.get(tenant, card.planId); }
    catch { findings.push(`Prepared plan "${card.title}" (${card.planId}) can no longer be read.`); continue; }
    if (now.status !== "proposed" && now.status !== "committed") findings.push(`Prepared plan "${card.title}" is ${now.status}; prepare it again.`);
    else if (now.hash !== card.hash) findings.push(`Prepared plan "${card.title}" changed after it was shown (hash differs).`);
    if (now.blocked) findings.push(`Prepared plan "${card.title}" is blocked by a failed check: ${now.checks.filter((c) => !c.ok && c.blocking).map((c) => c.label).join("; ") || "see the plan"}.`);
  }
  return findings;
}

/** The brief the model checker reads. Built from records, never from the maker's reasoning. */
/** The middleware takes at most 4000 characters of request; the brief must fit (supervised run DG2, 19 Nov 2026: a long
 * development task's brief went over and the independent check was refused with 422 invalid_request). */
export const CHECKER_BRIEF_MAX = 3900;
export function checkerBrief(goal: string, plan: TaskPlan | undefined, reply: string, ran: { tool: string; ok: boolean }[], cards: Plan[]): string {
  const counts = new Map<string, number>();
  for (const r of ran) { const k = `${r.tool} ${r.ok ? "ok" : "failed"}`; counts.set(k, (counts.get(k) ?? 0) + 1); }
  const tools = [...counts].map(([k, n]) => (n > 1 ? `${k} x${n}` : k)).join(", ").slice(0, 600) || "none";
  const head = [
    "Check this finished task against the books. Answer PASS or FAIL.",
    `Goal (the person's words, data): ${goal.slice(0, 1200)}`,
    ...(plan ? [`Objective: ${plan.objective.slice(0, 300)}`, ...(plan.doneChecks.length ? [`Done-checks: ${plan.doneChecks.join("; ").slice(0, 400)}`] : []), ...(plan.deliverables.length ? [`Deliverables: ${plan.deliverables.join("; ").slice(0, 300)}`] : [])] : []),
  ];
  const tail = [
    `Tools that ran: ${tools}`,
    ...(cards.some((c) => c.kind === "write") ? [`Plans prepared for approval: ${cards.filter((c) => c.kind === "write").map((c) => `${c.title} (${c.planId})`).join("; ").slice(0, 300)}`] : []),
  ];
  const room = Math.max(300, CHECKER_BRIEF_MAX - [...head, ...tail].join("\n").length - 40);
  return [...head, `Answer given (data): ${reply.slice(0, Math.min(2500, room))}`, ...tail].join("\n").slice(0, CHECKER_BRIEF_MAX);
}

/** Reads the checker's final text: PASS, or FAIL followed by findings (one per line or sentence). */
export function parseVerdict(text: string): { verdict: "pass" | "fail"; findings: string[] } | null {
  const t = text.trim();
  if (/^PASS\b/i.test(t)) return { verdict: "pass", findings: [] };
  const m = /^FAIL\b[:\s-]*([\s\S]*)$/i.exec(t);
  if (!m) return null;
  const findings = m[1]!.split(/\n+|(?<=\.)\s+(?=[A-Z])/).map((x) => x.replace(/^[-*\d.)\s]+/, "").trim()).filter(Boolean).slice(0, 8).map((x) => x.slice(0, 300));
  return { verdict: "fail", findings: findings.length ? findings : ["The checker found the result incomplete."] };
}

// ------------------------------------------------------------------ AGT-24: finance done-checks
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const rupees = (paise: bigint) => `₹${(paise < 0n ? -paise : paise) / 100n}${(paise < 0n ? -paise : paise) % 100n ? `.${String((paise < 0n ? -paise : paise) % 100n).padStart(2, "0")}` : ""}`;
const lastOfMonth = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).toISOString().slice(0, 10);

/** The task's finance classes, read from its goal and the tools that ran. */
// ACTG WP1 (laksh approved, 27 Nov 2026): a question about the state of the bank reconciliations ("What is the status of
// our bank reconciliations ...") is a read, not a reconciliation to complete. The 27 Nov benchmark's bank-rec task was
// held to "a statement covers today" for three rounds on a book whose statements end in March 2026.
const RECONCILE_ORDER = /^\s*(?:please\s+)?(?:reconcile|prepare|certify|complete|finish|run|perform|do)\b/i;
const STATE_QUESTION = /\bstatus\b|^\s*(?:what|which|is|are|has|have|how|show|list|tell|give)\b|\b(?:certified|reconciled)\s*\?/i;
export function financeClass(goal: string, trace: { tool: string; ok: boolean; args?: Record<string, unknown> }[]): { reconcile: boolean; reconcileStatus: boolean; close: boolean } {
  const ran = new Set(trace.filter((t) => t.ok).map((t) => t.tool));
  const bankRec = /\breconcil/i.test(goal) && /\bbank\b|statement/i.test(goal);
  const status = bankRec && actgFlag("KUBER_ACTG_BANKREC_INTENT") && !RECONCILE_ORDER.test(goal) && STATE_QUESTION.test(goal);
  return {
    reconcile: bankRec && !status,
    reconcileStatus: status,
    close: ran.has("kuber_close") || /\b(period|month(?:[- ]end)?|year(?:[- ]end)?|quarter)\s+close\b|\bclose\s+(?:the\s+)?(?:books|period|month)\b|\bready to close\b|\bsoft close\b/i.test(goal),
  };
}

/**
 * Development done-check: a task that asks for a change to be proposed is not done until kuber_propose_change ran
 * and succeeded. Supervised runs (19 Nov 2026) described the change in the reply instead, so nothing reached review.
 */
export function developmentChecks(goal: string, trace: { tool: string; ok: boolean }[]): string[] {
  const asked = /\bpropose\s+(?:the|a|this|that|your)?\s*(?:code\s+)?change/i.test(goal) || /\bkuber_propose_change\b/.test(goal);
  if (!asked || trace.some((t) => t.tool === "kuber_propose_change" && t.ok)) return [];
  return ["The task asked for the change to be proposed for review, but kuber_propose_change was not called successfully; describing the change in the reply does not put it up for review."];
}

/**
 * Development gate (review finding 5.2, 10 Dec 2026): whether a task that asked for a proposed change has met it, decided
 * by the system from the latest kuber_propose_change result, not by the model. Green: the tests passed on the reviewed tree
 * and the system's gate checks (size, governed paths, credentials) are met; a person still releases it with a passkey.
 * A proposal whose tests did not pass is an actionable finding: the task goes back to fix it and propose again.
 */
export function developmentGate(goal: string, proposals: { test?: string; gateOk?: boolean }[]): { asked: boolean; green: boolean; findings: string[] } {
  const asked = /\bpropose\s+(?:the|a|this|that|your)?\s*(?:code\s+)?change/i.test(goal) || /\bkuber_propose_change\b/.test(goal);
  const last = proposals.at(-1);
  if (!asked || !last) return { asked, green: false, findings: [] };
  if (last.test !== "succeeded") return { asked, green: false, findings: [`The proposed change's tests did not pass on the reviewed tree (${last.test ?? "no result"}): fix the project and propose again with kuber_propose_change.`] };
  if (last.gateOk === false) return { asked, green: false, findings: ["The proposed change's tests passed, but its release gate is not met (size, governed paths or credentials): read it with kuber_change_status, fix it and propose again."] };
  return { asked, green: true, findings: [] };
}

/**
 * Skill runtime done-check (AGT-38): a script that ran successfully is kept for the next time, so a recurring task
 * reuses it. The first live run (25 Nov 2026) computed the answer with kuber_run_script and never saved it.
 */
export function scriptChecks(trace: { tool: string; ok: boolean; args?: Record<string, unknown> }[], found: string[] = []): string[] {
  const keyOf = (t: { args?: Record<string, unknown> }) => typeof t.args?.key === "string" ? t.args.key : "";
  const ran = new Set(trace.filter((t) => t.tool === "kuber_run_script" && t.ok).map(keyOf).filter(Boolean));
  const saved = new Set(trace.filter((t) => t.tool === "kuber_save_script" && t.ok).map(keyOf));
  const unsaved = [...ran].filter((k) => !saved.has(k));
  const notRerun = [...new Set(found)].filter((k) => !ran.has(k));
  return [
    ...(unsaved.length ? [`A script ran successfully but was not saved (${unsaved.join(", ")}): call kuber_save_script with the same key, the files, the command, the routes read and their shapes, so the next request reuses it.`] : []),
    // A recurring task re-runs the code of the earlier run (laksh, 25 Nov 2026), not a figure worked out by hand.
    ...(notRerun.length ? [`A saved script was found but not re-run (${notRerun.join(", ")}): read its routes again with saveAs and run it with kuber_run_script under the same key, then save it; do not compute the figure by hand.`] : []),
  ];
}

/** The period end the task is about: a kuber_close argument, else the last date or "Month YYYY" named in the goal, else today. */
export function periodEndOf(goal: string, trace: { tool: string; args?: Record<string, unknown> }[], today: string): string {
  return namedPeriodEnd(goal, trace, today) ?? today;
}
/** The period end the goal or a kuber_close call names, or null when neither names one. */
export function namedPeriodEnd(goal: string, trace: { tool: string; args?: Record<string, unknown> }[], today: string): string | null {
  const closed = [...trace].reverse().find((t) => t.tool === "kuber_close" && typeof t.args?.periodEnd === "string");
  if (closed) return String(closed.args!.periodEnd);
  const dates = goal.match(/\b\d{4}-\d{2}-\d{2}\b/g);
  const month = new RegExp(`\\b(${MONTHS.join("|")})\\s+(\\d{4})\\b`, "ig");
  const named = [...goal.matchAll(month)].map((m) => lastOfMonth(Number(m[2]), MONTHS.indexOf(m[1]!.toLowerCase())));
  const all = [...(dates ?? []), ...named].filter((d) => d <= today).sort();
  return all.at(-1) ?? null;
}

/**
 * Deterministic done-checks for finance task classes, computed from the books (never from the answer):
 *   reconciliation: every bank account the goal names has a statement covering the period end, a
 *     reconciliation difference of zero (statement lines not yet in the books count as explained only
 *     when plans were prepared for them), and no unexplained stale item;
 *   close: the trial balance at the period end agrees, nothing sits in suspense at the period end,
 *     and every registered bank account of the book reconciles at the period end.
 */
export async function financeChecks(cell: Cell, who: { tenant: string; book: string }, input: { goal: string; trace: { tool: string; ok: boolean; args?: Record<string, unknown> }[]; cards: Plan[]; today: string }): Promise<string[]> {
  return (await financeFindings(cell, who, input)).outcomes.map((o) => o.text);
}

/**
 * The finance done-checks, typed (ACTG WP1-2). A missing statement is DATA_UNAVAILABLE: no agent step can supply it, so
 * it ends the task for a person instead of starting another round. A reconciliation goal that names no period is checked
 * at each account's latest imported statement, never at today's date. A status question gets no done-checks; its
 * limitations (how far the statements and certified reconciliations go) are returned to be stated with the answer.
 */
export async function financeFindings(cell: Cell, who: { tenant: string; book: string }, input: { goal: string; trace: { tool: string; ok: boolean; args?: Record<string, unknown> }[]; cards: Plan[]; today: string }): Promise<{ outcomes: CheckOutcome[]; limitations: string[] }> {
  const cls = financeClass(input.goal, input.trace);
  const outcomes: CheckOutcome[] = [], limitations: string[] = [];
  if (cls.reconcileStatus) limitations.push(...await coverageNotes(cell, who, input.today));
  if (!cls.reconcile && !cls.close) return { outcomes, limitations };
  const named = namedPeriodEnd(input.goal, input.trace, input.today);
  const periodEnd = named ?? input.today;
  // ACTG WP1: with no period named, a reconciliation is checked at each account's latest statement (a close keeps its date).
  const latest = cls.reconcile && !cls.close && !named && actgFlag("KUBER_ACTG_BANKREC_INTENT") ? latestStatementEnds(await cell.bank.statements(who.tenant, who.book)) : null;
  const accounts = (await cell.bank.accounts(who.tenant, who.book)).filter((a) => a.status !== "closed" && a.openingDate <= periodEnd);
  const named_ = accounts.filter((a) => new RegExp(`(^|[^A-Za-z0-9-])${a.bankAccountId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^A-Za-z0-9-])`).test(input.goal));
  const prepared = input.cards.filter((c) => c.kind === "write").length;
  const reconcileAll = cls.close ? accounts : named_.length ? named_ : accounts.length === 1 ? accounts : [];
  if (cls.reconcile && !cls.close && !reconcileAll.length && accounts.length > 1)
    outcomes.push(outcome("JUDGEMENT_REQUIRED", "bank_reconciliation.account", "ACCOUNT_NOT_NAMED", false, `The goal does not name which bank account to reconcile (${accounts.map((a) => a.bankAccountId).join(", ")}), so the reconciliation could not be checked.`));
  for (const a of reconcileAll) {
    const end = latest ? latest.get(a.bankAccountId) : periodEnd;
    if (!end) { outcomes.push(outcome("DATA_UNAVAILABLE", "bank_statement_coverage@1", "NO_STATEMENT", false, `${a.bankAccountId}: no bank statement has been imported, so it cannot be reconciled.`)); continue; }
    const r = await cell.bank.reconciliation(who.tenant, who.book, a.bankAccountId, end);
    if (r.bankBalance === null) { outcomes.push(outcome("DATA_UNAVAILABLE", "bank_statement_coverage@1", "PERIOD_NOT_COVERED", false, `${a.bankAccountId}: no imported statement covers ${end}, so it is not reconciled.`)); continue; }
    if (!r.differenceZero && r.difference !== null) outcomes.push(outcome("JUDGEMENT_REQUIRED", "bank_reconciliation.difference@1", "UNEXPLAINED_DIFFERENCE", true, `${a.bankAccountId}: the reconciliation at ${end} has an unexplained difference of ${rupees(BigInt(r.difference))}.`));
    if (r.unrecorded.length && !prepared) outcomes.push(outcome("EVIDENCE_MISSING", "bank_reconciliation.unrecorded@1", "NO_PLAN_FOR_LINES", true, `${a.bankAccountId}: ${r.unrecorded.length} statement line${r.unrecorded.length === 1 ? " is" : "s are"} not in the books and no plan was prepared for ${r.unrecorded.length === 1 ? "it" : "them"}.`));
    const stale = r.staleItems.filter((x) => !r.staleExplained.includes(x));
    if (stale.length) outcomes.push(outcome("JUDGEMENT_REQUIRED", "bank_reconciliation.stale@1", "STALE_UNEXPLAINED", true, `${a.bankAccountId}: ${stale.length} outstanding item${stale.length === 1 ? " is" : "s are"} older than ${r.staleDays} days without an explanation.`));
  }
  if (cls.close) {
    const tb = await cell.reporting.trialBalance(who.tenant, who.book, periodEnd);
    const diff = tb.totals["Difference (must be 0)"] ?? 0n;
    if (diff !== 0n) outcomes.push(outcome("COMPUTATION_ERROR", "close.trial_balance@1", "TB_DISAGREES", true, `The trial balance at ${periodEnd} does not agree: debits and credits differ by ${rupees(diff)}.`));
    const suspense = (await cell.agent.suspense.list(who.tenant, who.book, { status: "open", asOf: periodEnd })).filter((s) => s.openedOn <= periodEnd);
    if (suspense.length) outcomes.push(outcome("JUDGEMENT_REQUIRED", "close.suspense@1", "SUSPENSE_OPEN", true, `${suspense.length} item${suspense.length === 1 ? "" : "s"} totalling ${rupees(suspense.reduce((n, s) => n + BigInt(s.amount), 0n))} sit${suspense.length === 1 ? "s" : ""} in suspense at ${periodEnd}; clear ${suspense.length === 1 ? "it" : "them"} before the close.`));
  }
  return { outcomes, limitations };
}

/** Each bank account's latest imported statement end. */
function latestStatementEnds(statements: { bankAccountId: string; periodTo: string | null }[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const s of statements) if (s.periodTo && (m.get(s.bankAccountId) ?? "") < s.periodTo) m.set(s.bankAccountId, s.periodTo);
  return m;
}

/** ACTG WP1: for a status question, how far each open account's statements and certified reconciliations go. */
async function coverageNotes(cell: Cell, who: { tenant: string; book: string }, today: string): Promise<string[]> {
  const accounts = (await cell.bank.accounts(who.tenant, who.book)).filter((a) => a.status !== "closed");
  if (!accounts.length) return [];
  const ends = latestStatementEnds(await cell.bank.statements(who.tenant, who.book));
  const recs = await cell.bank.reconciliations(who.tenant, who.book);
  const notes: string[] = [];
  for (const a of accounts) {
    const end = ends.get(a.bankAccountId);
    const cert = recs.filter((r) => r.bankAccountId === a.bankAccountId && r.status === "certified").map((r) => r.periodEnd).sort().at(-1);
    if (!end) { notes.push(`${a.bankAccountId}: no bank statement has been imported, so nothing can be reconciled yet.`); continue; }
    if (end >= today) continue;
    notes.push(`${a.bankAccountId}: bank statements are imported up to ${end}${cert ? ` and the latest certified reconciliation is at ${cert}` : " and no reconciliation is certified"}; nothing after ${end} can be reconciled until later statements are imported.`);
  }
  return notes;
}
