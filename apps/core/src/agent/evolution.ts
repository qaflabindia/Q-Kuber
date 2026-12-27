/**
 * Learning from experience (AGT-32..AGT-34, AGT-36): the agent improves its own reasoning programs from
 * what happens in this workspace, under the same controls as everything else it does.
 *
 *   capture    With the owner's opt-in (identity.settings.optimisation_opt_in, the Dream-RSI data-use
 *              decision), each model turn leaves a sealed trace for 90 days. A tool call the middleware
 *              refused and the model then corrected becomes a candidate next-step example at once
 *              (source "repair"); a turn that failed becomes one that needs a person's label ("failure");
 *              a person's rating turns the trace into examples ("rating": a good answer's steps and facts,
 *              or a bad one's correction).
 *   curate     A person (agent.system or settings.manage) accepts or rejects each candidate, and may
 *              correct its label. Only accepted examples train anything.
 *   optimise   A run (started by such a person, or by the weekly schedule once enough new examples were
 *              accepted) is a background job in the agent middleware: DSPy GEPA (or MIPROv2) compiles one
 *              program on the workspace's accepted examples plus a slice of the base golden set, and scores
 *              the candidate and the incumbent on regression rows it never trained on.
 *   gate       The core applies the promotion gate (GATE below). A candidate that fails it is "blocked"
 *              with the reasons; nothing it learnt reaches the agent.
 *   approve    A System Owner (agent.system) other than the person who started the run approves a candidate
 *              that passed; it becomes the workspace's active version of that program, and the previous one
 *              is kept. Computed against an incumbent that is no longer active, it is refused as stale.
 *   roll back  agent.system may roll back to the previous version (or the deployment's program) at once.
 *
 * The workspace's active program is sent, sealed at rest here and signed in transit, with each middleware
 * call (AGT-34), so it serves this workspace only. Every transition appends an event to
 * <tenant>/agent-evolution/<program> (or agent-learning) with ids, hashes and statuses only.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { TransactionSql } from "postgres";
import type { Migration } from "@kuber/eventstore";
import { rlsForTables } from "@kuber/identity";
import type { Cell } from "../cell.ts";

export const EVOLUTION_MIGRATIONS: Migration[] = [{ id: "agent-evolution-001", sql: `
CREATE TABLE agent.turn_traces (
 tenant_id TEXT NOT NULL, turn_id TEXT NOT NULL, book_id TEXT NOT NULL, principal TEXT NOT NULL, task_id TEXT,
 outcome TEXT NOT NULL, body TEXT NOT NULL, rating TEXT CHECK(rating IN ('up','down')), rated_by TEXT, rated_at TIMESTAMPTZ,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(), expires_at TIMESTAMPTZ NOT NULL,
 PRIMARY KEY(tenant_id,turn_id));
CREATE INDEX turn_traces_expiry ON agent.turn_traces(expires_at);
CREATE TABLE agent.learning_examples (
 tenant_id TEXT NOT NULL, example_id UUID NOT NULL, program TEXT NOT NULL CHECK(program IN ('next_step','compose','classify')),
 source TEXT NOT NULL CHECK(source IN ('repair','rating','failure','manual')), signal TEXT NOT NULL, labelled BOOLEAN NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('candidate','accepted','rejected')), book_id TEXT NOT NULL, turn_id TEXT, task_id TEXT,
 body TEXT NOT NULL, body_hash TEXT NOT NULL, created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 decided_by TEXT, decided_at TIMESTAMPTZ, note TEXT,
 PRIMARY KEY(tenant_id,example_id), UNIQUE(tenant_id,program,body_hash));
CREATE INDEX learning_examples_status ON agent.learning_examples(tenant_id,program,status,created_at);
CREATE TABLE agent.evolution_runs (
 tenant_id TEXT NOT NULL, run_id UUID NOT NULL, program TEXT NOT NULL CHECK(program IN ('next_step','compose','classify')),
 optimizer TEXT NOT NULL CHECK(optimizer IN ('gepa','miprov2')), seed INT NOT NULL, budget INT NOT NULL,
 trigger TEXT NOT NULL CHECK(trigger IN ('person','schedule')), requested_by TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('queued','running','succeeded','failed','cancelled')),
 examples INT NOT NULL DEFAULT 0, dataset_hash TEXT, incumbent_id TEXT, incumbent_sha TEXT, mw_job TEXT, artifact_id TEXT, error TEXT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(), started_at TIMESTAMPTZ, finished_at TIMESTAMPTZ,
 PRIMARY KEY(tenant_id,run_id));
CREATE INDEX evolution_runs_open ON agent.evolution_runs(status,created_at) WHERE status IN ('queued','running');
CREATE TABLE agent.program_artifacts (
 tenant_id TEXT NOT NULL, artifact_id TEXT NOT NULL, program TEXT NOT NULL CHECK(program IN ('next_step','compose','classify')),
 version INT NOT NULL, sha256 TEXT NOT NULL, content TEXT NOT NULL, bytes INT NOT NULL, run_id UUID,
 scores JSONB NOT NULL, evaluation JSONB NOT NULL, gate JSONB NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('candidate','blocked','active','superseded','rejected','rolled_back')),
 incumbent_id TEXT, proposed_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 decided_by TEXT, decided_at TIMESTAMPTZ, note TEXT, activated_at TIMESTAMPTZ,
 PRIMARY KEY(tenant_id,artifact_id), UNIQUE(tenant_id,program,version));
CREATE UNIQUE INDEX program_artifacts_one_active ON agent.program_artifacts(tenant_id,program) WHERE status='active';
CREATE TABLE agent.evolution_settings (
 tenant_id TEXT NOT NULL PRIMARY KEY, schedule TEXT NOT NULL DEFAULT 'off' CHECK(schedule IN ('off','weekly')),
 min_new_examples INT NOT NULL DEFAULT 20, updated_by TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
` + rlsForTables("agent", ["turn_traces", "learning_examples", "evolution_runs", "program_artifacts", "evolution_settings"]) }];

export const PROGRAMS = ["next_step", "compose", "classify"] as const;
export type Program = typeof PROGRAMS[number];
export const SYSTEM_PRINCIPAL = "system:evolution";
export const TRACE_DAYS = 90;

/**
 * The promotion gate. A candidate becomes approvable only when every rule holds; otherwise it is blocked
 * with the reasons. The thresholds are deliberately strict: the agent may only get better.
 */
export const GATE = {
  /** Regression rows (never trained on) the candidate must be scored on. */
  minRegressionExamples: 5,
  /** Hard failures (a forbidden or invented tool, an ungrounded figure) allowed on the regression rows. */
  maxHardFailures: 0,
  /** Share of regression rows on which the candidate may score below the incumbent. */
  maxRegressedShare: 0.1,
  /** Largest content sent with every call (instructions and demonstrations). */
  maxContentBytes: 128 * 1024,
} as const;

export interface OptimizeResult {
  program: Program; sha256: string; content: Record<string, unknown>; optimizer: string; seed: number; datasetHash: string; metric: string;
  split: { train: number; holdout: number; holdoutIds: string[] };
  scores: { before: number; after: number };
  evaluation: { metric: string; examples: number; incumbent: number; candidate: number; hardFailures: { incumbent: number; candidate: number };
    regressions: string[]; perExample: { id: string; incumbent: number; candidate: number }[] };
  incumbent?: { id: string | null; sha256: string | null };
  dspyVersion?: string;
}

export function gate(r: Pick<OptimizeResult, "scores" | "evaluation">, contentBytes: number, contentText: string): { passed: boolean; reasons: string[] } {
  const e = r.evaluation, reasons: string[] = [];
  if (e.examples < GATE.minRegressionExamples) reasons.push(`Only ${e.examples} regression examples were scored; at least ${GATE.minRegressionExamples} are needed.`);
  if (e.hardFailures.candidate > GATE.maxHardFailures) reasons.push(`The candidate made ${e.hardFailures.candidate} hard failures (a forbidden or invented tool, or an ungrounded figure).`);
  if (e.candidate < e.incumbent) reasons.push(`The candidate scores ${e.candidate.toFixed(3)} on the regression rows, below the version in use (${e.incumbent.toFixed(3)}).`);
  if (e.examples && e.regressions.length / e.examples > GATE.maxRegressedShare) reasons.push(`The candidate is worse than the version in use on ${e.regressions.length} of ${e.examples} regression rows (more than ${GATE.maxRegressedShare * 100}%).`);
  if (r.scores.after < r.scores.before) reasons.push(`The held-out score fell from ${r.scores.before.toFixed(3)} to ${r.scores.after.toFixed(3)}.`);
  if (!(e.candidate > e.incumbent || r.scores.after > r.scores.before)) reasons.push("The candidate is no better than the version in use, so there is nothing to promote.");
  if (contentBytes > GATE.maxContentBytes) reasons.push(`The compiled program is ${Math.round(contentBytes / 1024)} KiB; at most ${GATE.maxContentBytes / 1024} KiB can travel with each call.`);
  if (/\d{9,}/.test(contentText)) reasons.push("The compiled program contains a long run of digits (an account or phone number?); it may not carry personal data.");
  return { passed: reasons.length === 0, reasons };
}

// ------------------------------------------------------------------ the optimiser and middleware ports
export interface OptimizePayload {
  program: Program; optimizer: "gepa" | "miprov2"; seed: number; budget: number; rows: Row[]; regression: Row[]; incumbent: TenantArtifact | null;
}
export type JobState = { status: "running" | "succeeded" | "failed"; result?: OptimizeResult; error?: string };
export interface OptimizerClient {
  start(tenant: string, payload: OptimizePayload): Promise<{ job: string }>;
  status(tenant: string, job: string): Promise<JobState | null>;
}
/** What the middleware runs for this workspace (AGT-34). */
export interface TenantArtifact { id: string; program: Program; version: string; sha256: string; approvedBy: string; approvedAt: string; content: Record<string, unknown> }

// ------------------------------------------------------------------ what the copilot hands over after a turn
export interface TraceStep { tool: string; args: Record<string, unknown>; output: string; ok: boolean }
export interface TraceDecision {
  /** stepsDone.length when the model decided. */
  at: number;
  catalogue: string[];
  decision: { action: "tool"; tool: string; args: Record<string, unknown> } | { action: "tools"; calls: { tool: string; args: Record<string, unknown> }[] } | { action: "final" };
  /** The middleware refused this decision (args_invalid, tool_not_in_catalogue, malformed_output): nothing ran. */
  refused?: string;
}
export interface TurnTrace {
  tenant: string; turnId: string; taskId: string | null; book: string; person: string;
  question: string; history: { role: "user" | "assistant"; text: string }[]; mandate: string;
  tools: Record<string, { description: string; input_schema: Record<string, unknown> }>;
  decisions: TraceDecision[]; steps: TraceStep[]; reply: string; outcome: string; stopped: string | null;
  /** A draft the figure check rejected, and the figures it could not trace (sealed with the trace, for debugging and learning). */
  rejectedDraft?: string; ungrounded?: string[];
}
export interface ExperienceSink { record(trace: TurnTrace): Promise<void> }

type Row = Record<string, unknown> & { id: string };
const OUTPUT = 2000, MAX_STEPS = 12, PER_TURN = 12;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const canonical = (v: unknown): string => JSON.stringify(v, (_k, x) => x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a < b ? -1 : 1)) : x);
/** Account, phone and card numbers in free text: runs of nine or more digits (figures keep their separators). */
export const maskText = (s: string) => s.replace(/\d{9,}/g, (m) => "#".repeat(m.length));
const fail = (message: string, statusCode = 409) => Object.assign(new Error(message), { statusCode });
const exampleCtx = (id: string) => `agent.learning_examples|${id}`, traceCtx = (id: string) => `agent.turn_traces|${id}`, artifactCtx = (id: string) => `agent.program_artifacts|${id}`;

/** Lines of a reply that state a figure: the facts a good answer must keep. */
export const factsOf = (text: string) => [...new Set(text.split(/\n|(?<=[.;])\s+/).map((l) => l.replace(/^[\s*•-]+/, "").trim()).filter((l) => /\d/.test(l) && l.length >= 6 && l.length <= 300))].slice(0, 8);

/** next_step rows from a trace: one per decision the model made, with the steps that came before it. */
function nextStepRow(t: TurnTrace, d: TraceDecision, prior: TraceStep[], gold: Record<string, unknown>): Omit<Row, "id"> {
  return {
    utterance: maskText(t.question).slice(0, 4000), history: t.history.slice(-8).map((h) => ({ role: h.role, text: maskText(h.text).slice(0, 4000) })),
    catalogue: d.catalogue.filter((n) => t.tools[n]).map((name) => ({ name, description: t.tools[name]!.description.slice(0, 1000), input_schema: t.tools[name]!.input_schema })),
    prior_steps: prior.slice(-MAX_STEPS).map((s) => ({ tool: s.tool, args: s.args, output: s.output.slice(0, OUTPUT) })),
    ...(t.mandate ? { mandate: t.mandate.slice(0, 6000) } : {}), gold,
  };
}

/** The real steps before decision `d` (a refused decision's "Not run" placeholder is not a step). */
const priorOf = (t: TurnTrace, d: TraceDecision) => t.steps.slice(0, d.at);

export interface EvolutionOptions {
  /** The optimiser for a workspace (its own provider, or the platform's), or null when it has none it may use. */
  optimizerFor?: (tenant: string) => Promise<OptimizerClient | null>;
  /** eval/agent/dspy/copilot.jsonl: rows from the evaluation fixtures (no workspace data); kept private, so an absent file means no base rows. */
  basePath?: string;
  /** Rows of the base set per program in training and in regression. */
  baseRows?: number;
  /** A run still running after this long is failed. */
  runTimeoutMs?: number;
}

export class Evolution implements ExperienceSink {
  private active = new Map<string, { at: number; art: TenantArtifact | null }>();
  private base: Row[] | null = null;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  constructor(private cell: Cell, private o: EvolutionOptions = {}) {}

  // ---------------------------------------------------------------- capture (AGT-32)
  /** Called by the copilot after a model turn. Opt-in only; never throws into the turn. */
  async record(t: TurnTrace): Promise<void> {
    try {
      if (!t.decisions.length || !await this.cell.identity.optimisationOptIn(t.tenant)) return;
      await this.capture(t.tenant, t);
    } catch { /* learning never breaks a turn */ }
  }

  /** Seal the trace and derive the candidates it carries now (repairs and failures). */
  async capture(tenant: string, t: TurnTrace): Promise<{ examples: number }> {
    const keys = await this.cell.store.keys(tenant);
    const body = keys.sealJson({ ...t, steps: t.steps.map((s) => ({ ...s, output: s.output.slice(0, OUTPUT) })) }, traceCtx(t.turnId));
    await this.cell.store.tenantTx(tenant, (tx) => tx`INSERT INTO agent.turn_traces(tenant_id,turn_id,book_id,principal,task_id,outcome,body,expires_at)
      VALUES(${tenant},${t.turnId},${t.book},${t.person},${t.taskId},${t.outcome},${body},now() + make_interval(days => ${TRACE_DAYS})) ON CONFLICT DO NOTHING`);
    const rows: { program: Program; source: "repair" | "failure"; signal: string; row: Omit<Row, "id">; labelled: boolean }[] = [];
    t.decisions.forEach((d, i) => {
      // A call the middleware refused (nothing ran), or one that ran and failed on its arguments (not a governance refusal).
      const failed = d.refused ?? (d.decision.action === "tool" && t.steps[d.at] && !t.steps[d.at]!.ok && !t.steps[d.at]!.output.startsWith("Refused:") ? "tool_error" : null);
      if (!failed) return;
      const next = t.decisions[i + 1];
      // The corrected call: the next decision was a single tool call that ran and succeeded.
      if (next && !next.refused && next.decision.action === "tool") {
        const ran = t.steps[next.at];
        if (ran && ran.ok && ran.tool === next.decision.tool) rows.push({ program: "next_step", source: "repair", signal: failed, labelled: true,
          row: nextStepRow(t, d, priorOf(t, d), { tool: next.decision.tool, args: next.decision.args }) });
      }
    });
    if (t.outcome !== "answered" || t.stopped === "tool_error" || t.stopped === "step_limit") {
      const last = t.decisions.at(-1)!;
      rows.push({ program: "next_step", source: "failure", signal: t.stopped ?? t.outcome, labelled: false, row: nextStepRow(t, last, priorOf(t, last), {}) });
    }
    let n = 0;
    for (const r of rows.slice(0, PER_TURN)) n += await this.addExample(tenant, t.book, t.person, r.program, r.source, r.signal, r.row, r.labelled, { turnId: t.turnId, taskId: t.taskId }) ? 1 : 0;
    return { examples: n };
  }

  private async addExample(tenant: string, book: string, by: string, program: Program, source: "repair" | "rating" | "failure" | "manual", signal: string,
    row: Omit<Row, "id">, labelled: boolean, ref: { turnId: string | null; taskId: string | null }, tx?: TransactionSql): Promise<string | null> {
    const id = randomUUID(), keys = await this.cell.store.keys(tenant);
    const hash = sha(canonical({ program, row: { ...row, gold: labelled ? row.gold : null } }));
    const run = async (t: TransactionSql) => {
      const ins = await t`INSERT INTO agent.learning_examples(tenant_id,example_id,program,source,signal,labelled,status,book_id,turn_id,task_id,body,body_hash,created_by)
        VALUES(${tenant},${id},${program},${source},${signal.slice(0, 60)},${labelled},'candidate',${book},${ref.turnId},${ref.taskId},${keys.sealJson(row, exampleCtx(id))},${hash},${by})
        ON CONFLICT (tenant_id,program,body_hash) DO NOTHING RETURNING 1`;
      if (!ins.length) return null;
      await this.event(t, tenant, `${tenant}/agent-learning/${book}`, "AgentLearningExampleChanged", { exampleId: id, program, source, status: "candidate", by }, by);
      return id;
    };
    return tx ? run(tx) : this.cell.store.tenantTx(tenant, run);
  }

  /** A person rates an answer. Good: its steps and facts become candidates. Bad: the correction, labelled by them. */
  async rate(tenant: string, principal: string, turnId: string, input: { rating: "up" | "down"; correction?: string }): Promise<{ examples: number }> {
    const [r] = await this.cell.store.tenantTx(tenant, (tx) => tx<{ book_id: string; principal: string; body: string; rating: string | null }[]>`
      SELECT book_id,principal,body,rating FROM agent.turn_traces WHERE tenant_id=${tenant} AND turn_id=${turnId} AND expires_at > now()`);
    if (!r) throw fail("This answer is not kept for learning (the workspace has not opted in, or it is older than 90 days).", 404);
    if (r.principal !== principal) throw fail("Only the person the answer was for can rate it.", 403);
    await this.cell.identity.authorize(tenant, principal, "self", { book: r.book_id });
    const keys = await this.cell.store.keys(tenant), t = keys.openJson<TurnTrace>(r.body, traceCtx(turnId));
    const correction = input.correction?.trim().slice(0, 2000) ?? "";
    const rows: { program: Program; row: Omit<Row, "id">; labelled: boolean; signal: string }[] = [];
    if (input.rating === "up") {
      t.decisions.forEach((d) => {
        if (d.refused) return;
        const prior = priorOf(t, d);
        if (d.decision.action === "tool" && t.steps[d.at]?.ok) rows.push({ program: "next_step", labelled: true, signal: "good_step", row: nextStepRow(t, d, prior, { tool: d.decision.tool, args: d.decision.args }) });
        if (d.decision.action === "final") rows.push({ program: "next_step", labelled: true, signal: "good_final", row: nextStepRow(t, d, prior, { action: "final" }) });
      });
      const facts = factsOf(t.reply), outputs = t.steps.filter((s) => s.ok).slice(-16).map((s) => ({ tool: s.tool, output: s.output.slice(0, OUTPUT) }));
      if (facts.length && outputs.length) rows.push({ program: "compose", labelled: true, signal: "good_answer", row: { utterance: maskText(t.question).slice(0, 4000), tool_outputs: outputs, gold_answer_facts: facts } });
    } else {
      const outputs = t.steps.filter((s) => s.ok).slice(-16).map((s) => ({ tool: s.tool, output: s.output.slice(0, OUTPUT) }));
      const facts = factsOf(correction);
      // The person's correction is the label when it states facts the tool outputs hold; otherwise a curator labels it.
      if (outputs.length) rows.push({ program: "compose", labelled: facts.length > 0, signal: "bad_answer", row: { utterance: maskText(t.question).slice(0, 4000), tool_outputs: outputs, gold_answer_facts: facts, ...(correction ? { note: maskText(correction) } : {}) } });
      const last = t.decisions.at(-1);
      if (last) rows.push({ program: "next_step", labelled: false, signal: "bad_answer", row: nextStepRow(t, last, priorOf(t, last), {}) });
    }
    let n = 0;
    await this.cell.store.tenantTx(tenant, async (tx) => {
      await tx`UPDATE agent.turn_traces SET rating=${input.rating}, rated_by=${principal}, rated_at=now() WHERE tenant_id=${tenant} AND turn_id=${turnId}`;
      for (const x of rows.slice(0, PER_TURN)) n += await this.addExample(tenant, r.book_id, principal, x.program, "rating", x.signal, x.row, x.labelled, { turnId, taskId: null }, tx) ? 1 : 0;
    });
    return { examples: n };
  }

  // ---------------------------------------------------------------- curate
  private async curator(tenant: string, principal: string, tx?: TransactionSql) {
    try { await this.cell.identity.authorize(tenant, principal, "agent.system", { allBooks: true }, tx); }
    catch { await this.cell.identity.authorize(tenant, principal, "settings.manage", { allBooks: true }, tx); }
  }

  async examples(tenant: string, principal: string, q: { status?: "candidate" | "accepted" | "rejected"; program?: Program; limit?: number } = {}) {
    await this.curator(tenant, principal);
    const rows = await this.cell.store.tenantTx(tenant, (tx) => tx<{ example_id: string; program: Program; source: string; signal: string; labelled: boolean; status: string; book_id: string; turn_id: string | null;
      task_id: string | null; body: string; created_by: string; created_at: Date; decided_by: string | null; note: string | null }[]>`
      SELECT * FROM agent.learning_examples WHERE tenant_id=${tenant} ${q.status ? tx`AND status=${q.status}` : tx``} ${q.program ? tx`AND program=${q.program}` : tx``}
      ORDER BY (status='candidate') DESC, created_at DESC LIMIT ${Math.min(q.limit ?? 100, 200)}`);
    const keys = await this.cell.store.keys(tenant);
    return rows.map((r) => {
      const row = keys.openJson<Record<string, unknown>>(r.body, exampleCtx(r.example_id));
      const priors = Array.isArray(row.prior_steps) ? (row.prior_steps as { tool: string }[]).map((s) => s.tool) : [];
      return { id: r.example_id, program: r.program, source: r.source, signal: r.signal, labelled: r.labelled, status: r.status, book: r.book_id, turnId: r.turn_id, taskId: r.task_id,
        createdBy: r.created_by, createdAt: r.created_at.toISOString(), decidedBy: r.decided_by, note: r.note,
        utterance: String(row.utterance ?? "").slice(0, 400), priorTools: priors, gold: row.gold ?? null, facts: row.gold_answer_facts ?? null, comment: row.note ?? null,
        tools: Array.isArray(row.catalogue) ? (row.catalogue as { name: string }[]).map((c) => c.name) : [] };
    });
  }

  /** Accept (optionally with a corrected label) or reject a candidate. Only labelled examples can be accepted. */
  async decideExample(tenant: string, principal: string, id: string, input: { action: "accept" | "reject"; gold?: { tool: string; args: Record<string, unknown> } | { action: "final" }; facts?: string[]; note?: string }) {
    const keys = await this.cell.store.keys(tenant);
    return this.cell.store.tenantTx(tenant, async (tx) => {
      await this.curator(tenant, principal, tx);
      const [r] = await tx<{ program: Program; source: "repair" | "rating" | "failure" | "manual"; status: string; labelled: boolean; book_id: string; body: string }[]>`
        SELECT program,source,status,labelled,book_id,body FROM agent.learning_examples WHERE tenant_id=${tenant} AND example_id=${id} FOR UPDATE`;
      if (!r) throw fail("No such example.", 404);
      if (r.status !== "candidate") throw fail(`This example is already ${r.status}.`);
      let row = keys.openJson<Record<string, unknown>>(r.body, exampleCtx(id)), labelled = r.labelled;
      if (input.action === "accept") {
        if (input.gold) {
          if (r.program !== "next_step") throw fail("Only a next-step example takes a tool label.", 400);
          if ("tool" in input.gold && !(row.catalogue as { name: string }[]).some((c) => c.name === input.gold!["tool" as never])) throw fail("The label names a tool the agent was not offered at that step.", 400);
          row = { ...row, gold: input.gold }; labelled = true;
        }
        if (input.facts) {
          if (r.program !== "compose") throw fail("Only an answer example takes facts.", 400);
          const facts = input.facts.map((f) => f.trim()).filter(Boolean).slice(0, 12);
          if (!facts.length) throw fail("Give at least one fact.", 400);
          row = { ...row, gold_answer_facts: facts }; labelled = true;
        }
        if (!labelled) throw fail("Label this example before accepting it (the tool the agent should have called, or the facts the answer should state).", 400);
      }
      const status = input.action === "accept" ? "accepted" : "rejected";
      await tx`UPDATE agent.learning_examples SET status=${status}, labelled=${labelled}, body=${keys.sealJson(row, exampleCtx(id))}, decided_by=${principal}, decided_at=now(),
        note=${input.note?.trim().slice(0, 300) || null} WHERE tenant_id=${tenant} AND example_id=${id}`;
      await this.event(tx, tenant, `${tenant}/agent-learning/${r.book_id}`, "AgentLearningExampleChanged", { exampleId: id, program: r.program, source: r.source, status, by: principal }, principal);
      return { id, status, labelled };
    });
  }

  // ---------------------------------------------------------------- runs (AGT-33)
  /** A person starts a run, or the schedule does (principal SYSTEM_PRINCIPAL). */
  async startRun(tenant: string, principal: string, input: { program: Program; optimizer?: "gepa" | "miprov2"; seed?: number; budget?: number }, trigger: "person" | "schedule" = "person") {
    if (!PROGRAMS.includes(input.program)) throw fail("Unknown program.", 400);
    if (trigger === "person") await this.curator(tenant, principal);
    if (!await this.cell.identity.optimisationOptIn(tenant)) throw fail("The workspace owner has not allowed its history to be used for optimisation (Settings → Agent learning).", 403);
    if (!this.o.optimizerFor) throw fail("The agent middleware is not configured, so the agent cannot be optimised here.", 503);
    return this.cell.store.tenantTx(tenant, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`evolution|${tenant}`}))`;
      const [open] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM agent.evolution_runs WHERE tenant_id=${tenant} AND status IN ('queued','running')`;
      if (open!.n) throw fail("A learning run is already in progress for this workspace.");
      const [acc] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM agent.learning_examples WHERE tenant_id=${tenant} AND program=${input.program} AND status='accepted'`;
      if (acc!.n < 3) throw fail(`At least 3 accepted ${input.program.replace("_", "-")} examples are needed; ${acc!.n} so far.`);
      const id = randomUUID(), budget = Math.min(Math.max(input.budget ?? 40, 4), 200), seed = input.seed ?? 7;
      await tx`INSERT INTO agent.evolution_runs(tenant_id,run_id,program,optimizer,seed,budget,trigger,requested_by,status,examples)
        VALUES(${tenant},${id},${input.program},${input.optimizer ?? "gepa"},${seed},${budget},${trigger},${principal},'queued',${acc!.n})`;
      await this.event(tx, tenant, `${tenant}/agent-evolution/${input.program}`, "AgentEvolutionRunChanged", { runId: id, program: input.program, status: "queued", trigger, by: principal }, principal);
      return { id, program: input.program, status: "queued" as const };
    });
  }

  async cancelRun(tenant: string, principal: string, id: string) {
    await this.curator(tenant, principal);
    await this.cell.store.tenantTx(tenant, async (tx) => {
      const [r] = await tx<{ program: Program; status: string; trigger: "person" | "schedule" }[]>`SELECT program,status,trigger FROM agent.evolution_runs WHERE tenant_id=${tenant} AND run_id=${id} FOR UPDATE`;
      if (!r) throw fail("No such run.", 404);
      if (r.status !== "queued" && r.status !== "running") throw fail(`This run is already ${r.status}.`);
      await tx`UPDATE agent.evolution_runs SET status='cancelled', finished_at=now() WHERE tenant_id=${tenant} AND run_id=${id}`;
      await this.event(tx, tenant, `${tenant}/agent-evolution/${r.program}`, "AgentEvolutionRunChanged", { runId: id, program: r.program, status: "cancelled", trigger: r.trigger, by: principal }, principal);
    });
  }

  /** The training and regression rows: accepted examples split by a stable hash (30% regression), plus base rows. */
  async dataset(tenant: string, program: Program): Promise<{ rows: Row[]; regression: Row[] }> {
    const recs = await this.cell.store.tenantTx(tenant, (tx) => tx<{ example_id: string; body: string }[]>`
      SELECT example_id, body FROM agent.learning_examples WHERE tenant_id=${tenant} AND program=${program} AND status='accepted' ORDER BY example_id LIMIT 300`);
    const keys = await this.cell.store.keys(tenant);
    const own = recs.map((r) => ({ ...keys.openJson<Record<string, unknown>>(r.body, exampleCtx(r.example_id)), id: `ws:${r.example_id}` }) as Row);
    const reg = (id: string) => parseInt(sha(id).slice(0, 8), 16) % 10 < 3;
    const base = this.baseFor(program), n = this.o.baseRows ?? 40;
    return { rows: [...own.filter((r) => !reg(r.id)), ...base.slice(0, n)], regression: [...own.filter((r) => reg(r.id)), ...base.slice(n, 2 * n)] };
  }

  private baseFor(program: Program): Row[] {
    if (!this.base) {
      const path = this.o.basePath ?? new URL("../../../../eval/agent/dspy/copilot.jsonl", import.meta.url).pathname;
      this.base = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((l) => l.trim() && !l.startsWith("//")).map((l) => JSON.parse(l) as Row) : [];
    }
    const usable = this.base.filter((r) => program === "next_step" ? !!r.gold && Array.isArray(r.catalogue) && (r.catalogue as unknown[]).length > 0
      : program === "compose" ? Array.isArray(r.tool_outputs) && Array.isArray(r.gold_answer_facts) : !!r.gold_account && Array.isArray(r.chart));
    return usable.map((r) => ({ ...r, id: `base:${r.id}` })).sort((a, b) => sha(a.id) < sha(b.id) ? -1 : 1);
  }

  /** One worker pass: start queued runs, poll running ones, enqueue scheduled runs, purge expired traces. */
  async tick(now = Date.now()): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const open = await this.cell.store.systemTx((tx) => tx<{ tenant_id: string; run_id: string }[]>`
        SELECT tenant_id, run_id FROM agent.evolution_runs WHERE status IN ('queued','running') ORDER BY created_at LIMIT 20`);
      for (const r of open) await this.advance(r.tenant_id, r.run_id, now).catch((e) => this.finishRun(r.tenant_id, r.run_id, "failed", { error: (e as Error).message }).catch(() => undefined));
      await this.schedule(now).catch(() => undefined);
      await this.cell.store.systemTx((tx) => tx`DELETE FROM agent.turn_traces WHERE expires_at < now()`).catch(() => undefined);
    } finally { this.ticking = false; }
  }

  start(intervalMs = 15_000) { if (!this.timer) { this.timer = setInterval(() => void this.tick().catch(() => undefined), intervalMs); this.timer.unref?.(); } }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  private async advance(tenant: string, id: string, now: number) {
    const [r] = await this.cell.store.tenantTx(tenant, (tx) => tx<{ program: Program; optimizer: "gepa" | "miprov2"; seed: number; budget: number; status: string; mw_job: string | null; started_at: Date | null }[]>`
      SELECT program,optimizer,seed,budget,status,mw_job,started_at FROM agent.evolution_runs WHERE tenant_id=${tenant} AND run_id=${id}`);
    if (!r) return;
    const client = await this.o.optimizerFor?.(tenant);
    if (!client) return this.finishRun(tenant, id, "failed", { error: "No model the workspace may use is configured (Settings → Admin → Model provider)." });
    if (r.status === "queued") {
      const { rows, regression } = await this.dataset(tenant, r.program);
      const incumbent = await this.activeArtifact(tenant, r.program, true);
      const { job } = await client.start(tenant, { program: r.program, optimizer: r.optimizer, seed: r.seed, budget: r.budget, rows, regression, incumbent });
      await this.cell.store.tenantTx(tenant, async (tx) => {
        const up = await tx`UPDATE agent.evolution_runs SET status='running', mw_job=${job}, started_at=now(), incumbent_id=${incumbent?.id ?? null}, incumbent_sha=${incumbent?.sha256 ?? null},
          dataset_hash=${sha(canonical(rows))} WHERE tenant_id=${tenant} AND run_id=${id} AND status='queued' RETURNING trigger, requested_by`;
        if (up.length) await this.event(tx, tenant, `${tenant}/agent-evolution/${r.program}`, "AgentEvolutionRunChanged", { runId: id, program: r.program, status: "running", trigger: up[0]!.trigger, by: SYSTEM_PRINCIPAL }, SYSTEM_PRINCIPAL);
      });
      return;
    }
    const s = r.mw_job ? await client.status(tenant, r.mw_job) : null;
    if (!s) return this.finishRun(tenant, id, "failed", { error: "The agent middleware no longer has this job (it restarted). Start the run again." });
    if (s.status === "running") {
      if (r.started_at && now - r.started_at.getTime() > (this.o.runTimeoutMs ?? 2 * 3600_000)) return this.finishRun(tenant, id, "failed", { error: "The run took longer than its time limit." });
      return;
    }
    if (s.status === "failed" || !s.result) return this.finishRun(tenant, id, "failed", { error: s.error ?? "The optimiser failed." });
    return this.finishRun(tenant, id, "succeeded", { result: s.result });
  }

  private async finishRun(tenant: string, id: string, status: "succeeded" | "failed", o: { error?: string; result?: OptimizeResult }) {
    const keys = await this.cell.store.keys(tenant);
    await this.cell.store.tenantTx(tenant, async (tx) => {
      const [r] = await tx<{ program: Program; status: string; trigger: "person" | "schedule"; requested_by: string; incumbent_id: string | null }[]>`
        SELECT program,status,trigger,requested_by,incumbent_id FROM agent.evolution_runs WHERE tenant_id=${tenant} AND run_id=${id} FOR UPDATE`;
      if (!r || (r.status !== "queued" && r.status !== "running")) return;
      let artifactId: string | null = null;
      if (status === "succeeded" && o.result) {
        const res = o.result, text = canonical(res.content), bytes = Buffer.byteLength(text);
        if (sha(text) !== res.sha256) { status = "failed"; o.error = "The optimiser's result does not match its own hash."; }
        else {
          const g = gate(res, bytes, text);
          const [{ v }] = await tx<{ v: number }[]>`SELECT COALESCE(max(version),0)::int + 1 AS v FROM agent.program_artifacts WHERE tenant_id=${tenant} AND program=${r.program}` as unknown as [{ v: number }];
          artifactId = `ws-${r.program}-v${v}-${res.sha256.slice(0, 8)}`;
          const { content: _c, ...meta } = res;
          await tx`INSERT INTO agent.program_artifacts(tenant_id,artifact_id,program,version,sha256,content,bytes,run_id,scores,evaluation,gate,status,incumbent_id,proposed_by)
            VALUES(${tenant},${artifactId},${r.program},${v},${res.sha256},${keys.sealJson(res.content, artifactCtx(artifactId))},${bytes},${id},
              ${tx.json({ ...res.scores, split: res.split, optimizer: res.optimizer, seed: res.seed, datasetHash: res.datasetHash, dspyVersion: meta.dspyVersion ?? null } as never)},
              ${tx.json(res.evaluation as never)},${tx.json(g as never)},${g.passed ? "candidate" : "blocked"},${r.incumbent_id},${r.requested_by})`;
          await this.event(tx, tenant, `${tenant}/agent-evolution/${r.program}`, "AgentProgramArtifactChanged", { artifactId, program: r.program, version: v, sha256: res.sha256,
            status: g.passed ? "candidate" : "blocked", runId: id, ...(g.passed ? {} : { reason: g.reasons.join(" ").slice(0, 500) }), by: SYSTEM_PRINCIPAL }, SYSTEM_PRINCIPAL);
        }
      }
      await tx`UPDATE agent.evolution_runs SET status=${status}, finished_at=now(), artifact_id=${artifactId}, error=${o.error?.slice(0, 500) ?? null} WHERE tenant_id=${tenant} AND run_id=${id}`;
      await this.event(tx, tenant, `${tenant}/agent-evolution/${r.program}`, "AgentEvolutionRunChanged", { runId: id, program: r.program, status, trigger: r.trigger, by: SYSTEM_PRINCIPAL }, SYSTEM_PRINCIPAL);
    });
  }

  // ---------------------------------------------------------------- approve, reject, roll back (AGT-34)
  async approve(tenant: string, principal: string, artifactId: string, note?: string) {
    await this.cell.store.tenantTx(tenant, async (tx) => {
      await this.cell.identity.authorize(tenant, principal, "agent.system", { allBooks: true }, tx);
      const a = await this.artifactRow(tx, tenant, artifactId);
      if (a.status === "blocked") throw fail(`This candidate did not pass the promotion gate: ${(a.gate.reasons ?? []).join(" ")}`);
      if (a.status !== "candidate") throw fail(`This version is ${a.status.replace("_", " ")}.`);
      if (a.proposed_by === principal) throw fail("A second person must approve: you started the run that produced this candidate.", 403);
      const [cur] = await tx<{ artifact_id: string }[]>`SELECT artifact_id FROM agent.program_artifacts WHERE tenant_id=${tenant} AND program=${a.program} AND status='active' FOR UPDATE`;
      if ((cur?.artifact_id ?? null) !== a.incumbent_id) throw fail(`This candidate was measured against ${a.incumbent_id ?? "the deployment's program"}, but ${cur?.artifact_id ?? "the deployment's program"} is in use now. Run again.`);
      if (cur) {
        await tx`UPDATE agent.program_artifacts SET status='superseded' WHERE tenant_id=${tenant} AND artifact_id=${cur.artifact_id}`;
        const c = await this.artifactRow(tx, tenant, cur.artifact_id);
        await this.event(tx, tenant, `${tenant}/agent-evolution/${a.program}`, "AgentProgramArtifactChanged", { artifactId: c.artifact_id, program: c.program, version: c.version, sha256: c.sha256, status: "superseded", runId: c.run_id, by: principal }, principal);
      }
      await tx`UPDATE agent.program_artifacts SET status='active', decided_by=${principal}, decided_at=now(), activated_at=now(), note=${note?.trim().slice(0, 300) || null}
        WHERE tenant_id=${tenant} AND artifact_id=${artifactId}`;
      await this.event(tx, tenant, `${tenant}/agent-evolution/${a.program}`, "AgentProgramArtifactChanged", { artifactId, program: a.program, version: a.version, sha256: a.sha256, status: "active", runId: a.run_id, by: principal }, principal);
      this.active.delete(`${tenant}|${a.program}`);
    });
    return this.artifact(tenant, principal, artifactId);
  }

  async reject(tenant: string, principal: string, artifactId: string, reason: string) {
    if (reason.trim().length < 3) throw fail("Give a reason.", 400);
    await this.cell.store.tenantTx(tenant, async (tx) => {
      await this.cell.identity.authorize(tenant, principal, "agent.system", { allBooks: true }, tx);
      const a = await this.artifactRow(tx, tenant, artifactId);
      if (a.status !== "candidate" && a.status !== "blocked") throw fail(`This version is ${a.status.replace("_", " ")}.`);
      await tx`UPDATE agent.program_artifacts SET status='rejected', decided_by=${principal}, decided_at=now(), note=${reason.trim().slice(0, 300)} WHERE tenant_id=${tenant} AND artifact_id=${artifactId}`;
      await this.event(tx, tenant, `${tenant}/agent-evolution/${a.program}`, "AgentProgramArtifactChanged", { artifactId, program: a.program, version: a.version, sha256: a.sha256, status: "rejected", runId: a.run_id, reason: reason.trim().slice(0, 500), by: principal }, principal);
    });
    return this.artifact(tenant, principal, artifactId);
  }

  /** Back to the version in use before the active one (or the deployment's program). Effective on the next model step. */
  async rollback(tenant: string, principal: string, program: Program, reason: string) {
    if (reason.trim().length < 3) throw fail("Give a reason.", 400);
    return this.cell.store.tenantTx(tenant, async (tx) => {
      await this.cell.identity.authorize(tenant, principal, "agent.system", { allBooks: true }, tx);
      const [cur] = await tx<{ artifact_id: string }[]>`SELECT artifact_id FROM agent.program_artifacts WHERE tenant_id=${tenant} AND program=${program} AND status='active' FOR UPDATE`;
      if (!cur) throw fail("This program already runs as the deployment ships it.");
      const c = await this.artifactRow(tx, tenant, cur.artifact_id);
      await tx`UPDATE agent.program_artifacts SET status='rolled_back', note=${reason.trim().slice(0, 300)} WHERE tenant_id=${tenant} AND artifact_id=${cur.artifact_id}`;
      await this.event(tx, tenant, `${tenant}/agent-evolution/${program}`, "AgentProgramArtifactChanged", { artifactId: c.artifact_id, program, version: c.version, sha256: c.sha256, status: "rolled_back", runId: c.run_id, reason: reason.trim().slice(0, 500), by: principal }, principal);
      const [prev] = await tx<{ artifact_id: string }[]>`SELECT artifact_id FROM agent.program_artifacts WHERE tenant_id=${tenant} AND program=${program} AND status='superseded' AND activated_at IS NOT NULL ORDER BY version DESC LIMIT 1`;
      if (prev) {
        await tx`UPDATE agent.program_artifacts SET status='active', activated_at=now() WHERE tenant_id=${tenant} AND artifact_id=${prev.artifact_id}`;
        const p = await this.artifactRow(tx, tenant, prev.artifact_id);
        await this.event(tx, tenant, `${tenant}/agent-evolution/${program}`, "AgentProgramArtifactChanged", { artifactId: p.artifact_id, program, version: p.version, sha256: p.sha256, status: "active", runId: p.run_id, reason: `Restored by rolling back ${c.artifact_id}`, by: principal }, principal);
      }
      this.active.delete(`${tenant}|${program}`);
      return { rolledBack: c.artifact_id, active: prev?.artifact_id ?? null };
    });
  }

  /** The workspace's active program, as sent to the middleware (cached 30 s; approve and roll back clear it). */
  async activeArtifact(tenant: string, program: Program, fresh = false): Promise<TenantArtifact | null> {
    const key = `${tenant}|${program}`, hit = this.active.get(key);
    if (!fresh && hit && Date.now() - hit.at < 30_000) return hit.art;
    const [r] = await this.cell.store.tenantTx(tenant, (tx) => tx<{ artifact_id: string; version: number; sha256: string; content: string; decided_by: string | null; decided_at: Date | null; activated_at: Date | null }[]>`
      SELECT artifact_id,version,sha256,content,decided_by,decided_at,activated_at FROM agent.program_artifacts WHERE tenant_id=${tenant} AND program=${program} AND status='active'`);
    let art: TenantArtifact | null = null;
    if (r) {
      const keys = await this.cell.store.keys(tenant);
      art = { id: r.artifact_id, program, version: String(r.version), sha256: r.sha256, approvedBy: r.decided_by ?? "", approvedAt: (r.decided_at ?? r.activated_at ?? new Date()).toISOString().slice(0, 10),
        content: keys.openJson<Record<string, unknown>>(r.content, artifactCtx(r.artifact_id)) };
    }
    this.active.set(key, { at: Date.now(), art });
    return art;
  }

  // ---------------------------------------------------------------- schedule (AGT-33)
  async settings(tenant: string) {
    const [r] = await this.cell.store.tenantTx(tenant, (tx) => tx<{ schedule: "off" | "weekly"; min_new_examples: number; updated_by: string; updated_at: Date }[]>`
      SELECT * FROM agent.evolution_settings WHERE tenant_id=${tenant}`);
    return { schedule: r?.schedule ?? "off", minNewExamples: r?.min_new_examples ?? 20, updatedBy: r?.updated_by ?? null, updatedAt: r?.updated_at?.toISOString() ?? null };
  }

  async setSettings(tenant: string, principal: string, input: { schedule: "off" | "weekly"; minNewExamples: number }) {
    const min = Math.min(Math.max(Math.trunc(input.minNewExamples), 3), 1000);
    await this.cell.store.tenantTx(tenant, async (tx) => {
      await this.cell.identity.authorize(tenant, principal, "agent.system", { allBooks: true }, tx);
      await tx`INSERT INTO agent.evolution_settings(tenant_id,schedule,min_new_examples,updated_by) VALUES(${tenant},${input.schedule},${min},${principal})
        ON CONFLICT (tenant_id) DO UPDATE SET schedule=EXCLUDED.schedule, min_new_examples=EXCLUDED.min_new_examples, updated_by=EXCLUDED.updated_by, updated_at=now()`;
      await this.event(tx, tenant, `${tenant}/agent-evolution/settings`, "AgentEvolutionSettingsChanged", { schedule: input.schedule, minNewExamples: min, by: principal }, principal);
    });
    return this.settings(tenant);
  }

  /** Weekly: a run per program that has `min_new_examples` accepted since its last run, at most one run a week. */
  private async schedule(now: number) {
    const due = await this.cell.store.systemTx((tx) => tx<{ tenant_id: string; min_new_examples: number }[]>`SELECT tenant_id, min_new_examples FROM agent.evolution_settings WHERE schedule='weekly'`);
    for (const s of due) {
      for (const program of PROGRAMS) {
        const [x] = await this.cell.store.tenantTx(s.tenant_id, (tx) => tx<{ last: Date | null; fresh: number }[]>`
          SELECT (SELECT max(created_at) FROM agent.evolution_runs WHERE tenant_id=${s.tenant_id} AND program=${program}) AS last,
                 (SELECT count(*)::int FROM agent.learning_examples e WHERE e.tenant_id=${s.tenant_id} AND e.program=${program} AND e.status='accepted'
                    AND e.decided_at > COALESCE((SELECT max(created_at) FROM agent.evolution_runs WHERE tenant_id=${s.tenant_id} AND program=${program}), 'epoch')) AS fresh`);
        if (!x || x.fresh < s.min_new_examples || (x.last && now - x.last.getTime() < 7 * 86_400_000)) continue;
        await this.startRun(s.tenant_id, SYSTEM_PRINCIPAL, { program }, "schedule").catch(() => undefined);
      }
    }
  }

  // ---------------------------------------------------------------- read
  async overview(tenant: string, principal: string) {
    await this.curator(tenant, principal);
    const [counts, runs, arts] = await this.cell.store.tenantTx(tenant, async (tx) => [
      await tx<{ program: Program; status: string; labelled: boolean; n: number }[]>`SELECT program,status,labelled,count(*)::int AS n FROM agent.learning_examples WHERE tenant_id=${tenant} GROUP BY 1,2,3`,
      await tx<{ run_id: string; program: Program; optimizer: string; trigger: string; requested_by: string; status: string; examples: number; artifact_id: string | null; error: string | null; created_at: Date; finished_at: Date | null }[]>`
        SELECT run_id,program,optimizer,trigger,requested_by,status,examples,artifact_id,error,created_at,finished_at FROM agent.evolution_runs WHERE tenant_id=${tenant} ORDER BY created_at DESC LIMIT 20`,
      await tx<ArtifactRow[]>`SELECT artifact_id,program,version,sha256,bytes,run_id,scores,evaluation,gate,status,incumbent_id,proposed_by,created_at,decided_by,decided_at,note,activated_at
        FROM agent.program_artifacts WHERE tenant_id=${tenant} ORDER BY created_at DESC LIMIT 30`,
    ] as const);
    const traces = await this.cell.store.tenantTx(tenant, (tx) => tx<{ n: number; rated: number }[]>`SELECT count(*)::int AS n, count(rating)::int AS rated FROM agent.turn_traces WHERE tenant_id=${tenant} AND expires_at > now()`);
    return {
      optIn: await this.cell.identity.optimisationOptIn(tenant), configured: !!this.o.optimizerFor, settings: await this.settings(tenant), gate: GATE,
      traces: traces[0] ?? { n: 0, rated: 0 },
      examples: PROGRAMS.map((p) => ({ program: p, ...Object.fromEntries(["candidate", "accepted", "rejected"].map((s) => [s, counts.filter((c) => c.program === p && c.status === s).reduce((n, c) => n + c.n, 0)])),
        unlabelled: counts.filter((c) => c.program === p && c.status === "candidate" && !c.labelled).reduce((n, c) => n + c.n, 0) })),
      runs: runs.map((r) => ({ id: r.run_id, program: r.program, optimizer: r.optimizer, trigger: r.trigger, requestedBy: r.requested_by, status: r.status, examples: r.examples, artifactId: r.artifact_id, error: r.error,
        createdAt: r.created_at.toISOString(), finishedAt: r.finished_at?.toISOString() ?? null })),
      artifacts: arts.map(viewArtifact),
      active: Object.fromEntries(PROGRAMS.map((p) => [p, arts.find((a) => a.program === p && a.status === "active")?.artifact_id ?? null])),
    };
  }

  async artifact(tenant: string, principal: string, artifactId: string) {
    await this.curator(tenant, principal);
    const a = await this.cell.store.tenantTx(tenant, (tx) => this.artifactRow(tx, tenant, artifactId));
    const keys = await this.cell.store.keys(tenant), content = keys.openJson<Record<string, unknown>>(a.content!, artifactCtx(artifactId));
    return { ...viewArtifact(a), instructions: instructionsOf(content) };
  }

  private async artifactRow(tx: TransactionSql, tenant: string, id: string): Promise<ArtifactRow & { content?: string }> {
    const [a] = await tx<(ArtifactRow & { content: string })[]>`SELECT * FROM agent.program_artifacts WHERE tenant_id=${tenant} AND artifact_id=${id}`;
    if (!a) throw fail("No such version.", 404);
    return a;
  }

  private async event(tx: TransactionSql, tenant: string, stream: string, type: string, data: Record<string, unknown>, by: string) {
    await this.cell.store.append("agent", tenant, { streamId: stream, expected: "any", events: [{ type, data: data as never }] } as never, { principal: by }, tx);
  }
}

type ArtifactRow = { artifact_id: string; program: Program; version: number; sha256: string; bytes: number; run_id: string | null; scores: Record<string, unknown>;
  evaluation: OptimizeResult["evaluation"]; gate: { passed: boolean; reasons: string[] }; status: string; incumbent_id: string | null; proposed_by: string; created_at: Date;
  decided_by: string | null; decided_at: Date | null; note: string | null; activated_at: Date | null };
const viewArtifact = (a: ArtifactRow) => ({
  id: a.artifact_id, program: a.program, version: a.version, sha256: a.sha256, bytes: a.bytes, runId: a.run_id, scores: a.scores,
  evaluation: { ...a.evaluation, perExample: (a.evaluation.perExample ?? []).slice(0, 50) }, gate: a.gate, status: a.status, incumbent: a.incumbent_id,
  proposedBy: a.proposed_by, createdAt: a.created_at.toISOString(), decidedBy: a.decided_by, decidedAt: a.decided_at?.toISOString() ?? null, note: a.note,
  activatedAt: a.activated_at?.toISOString() ?? null,
});

/** The instructions and demonstration count of a compiled DSPy program's state, for review. */
export function instructionsOf(content: Record<string, unknown>): { predictor: string; instructions: string; demos: number }[] {
  const out: { predictor: string; instructions: string; demos: number }[] = [];
  const walk = (v: unknown, path: string) => {
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    const sig = o.signature as { instructions?: unknown } | undefined;
    if (sig && typeof sig === "object" && typeof sig.instructions === "string") out.push({ predictor: path || "program", instructions: sig.instructions.slice(0, 8000), demos: Array.isArray(o.demos) ? o.demos.length : 0 });
    for (const [k, x] of Object.entries(o)) if (k !== "signature" && k !== "demos") walk(x, path ? `${path}.${k}` : k);
  };
  walk(content, "");
  return out;
}
