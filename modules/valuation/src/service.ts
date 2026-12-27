import type { TransactionSql } from "postgres";
import {
  canonical, sha256, CreateValuationEngagement, ValuationSourceInput, PrepareValuationRun, VerifyValuationSource,
  ReviewValuationRun, ApproveValuationRun, ValuationResult,
  type Envelope, type EventData, type FeatureAccess, type ValuationDetail, type ValuationReport,
  type ValuationEngagementRecord, type ValuationSourceRecord, type ValuationRunRecord, type ValuationSourceVerification,
  type ValuationRunExecution, type ValuationRunReview, type ValuationRunApproval, type ValuationRunView, type ValuationSourceView,
} from "@kuber/contracts";
import type { EventStore, ModuleGuard } from "@kuber/eventstore";
import { VALUATION_MODELS } from "./models.ts";
import { checkInputs, runModel, ModelInputError, ENGINE_VERSION } from "./engine.ts";
import { assessFairValue, fairValueRelevant } from "./frameworks.ts";

export class ValuationError extends Error {
  constructor(public code: string, message: string, public status = 409) { super(message); }
}
export const valuationStream = (tenant: string, book: string) => `${tenant}/valuation/${book}`;

/** Everything after registration carries its stream position, so a report can be rebuilt as of its approval. */
interface At<T> { v: number; rec: T }
interface State {
  version: number;
  engagements: Map<string, ValuationEngagementRecord>;
  sources: Map<string, ValuationSourceRecord>;
  verifications: Map<string, At<ValuationSourceVerification>>;
  runs: Map<string, ValuationRunRecord>;
  executions: Map<string, ValuationRunExecution>;
  reviews: Map<string, At<ValuationRunReview>[]>;
  /** Per engagement, in order; the last is the current approved value. */
  approvals: Map<string, At<ValuationRunApproval>[]>;
}
const empty = (): State => ({ version: 0, engagements: new Map(), sources: new Map(), verifications: new Map(), runs: new Map(),
  executions: new Map(), reviews: new Map(), approvals: new Map() });
function evolve(s: State, e: Envelope): State {
  s.version = e.streamVersion;
  const v = e.streamVersion;
  switch (e.type) {
    case "ValuationEngagementCreated": { const d = e.data as EventData<"ValuationEngagementCreated">; s.engagements.set(d.engagementId, d); break; }
    case "ValuationSourceRegistered": { const d = e.data as EventData<"ValuationSourceRegistered">; s.sources.set(d.source.sourceId, d); break; }
    case "ValuationRunPrepared": { const d = e.data as EventData<"ValuationRunPrepared">; s.runs.set(d.runId, d); break; }
    case "ValuationSourceVerified": { const d = e.data as EventData<"ValuationSourceVerified">; s.verifications.set(d.sourceId, { v, rec: d }); break; }
    case "ValuationRunExecuted": { const d = e.data as EventData<"ValuationRunExecuted">; s.executions.set(d.runId, d); break; }
    case "ValuationRunReviewed": { const d = e.data as EventData<"ValuationRunReviewed">; s.reviews.set(d.runId, [...(s.reviews.get(d.runId) ?? []), { v, rec: d }]); break; }
    case "ValuationRunApproved": { const d = e.data as EventData<"ValuationRunApproved">; s.approvals.set(d.engagementId, [...(s.approvals.get(d.engagementId) ?? []), { v, rec: d }]); break; }
  }
  return s;
}

export interface ValuationDeps {
  store: EventStore;
  guard: ModuleGuard;
  /** Injected from identity; mandatory and checked in the same transaction as every write. */
  assertPremium: (tenant: string, tx: TransactionSql) => Promise<void>;
  access: (tenant: string, tx: TransactionSql) => Promise<FeatureAccess>;
  requireBook: (tenant: string, book: string, tx: TransactionSql) => Promise<void>;
  now?: () => string;
}
type Action = "valuation.read" | "valuation.prepare" | "valuation.run" | "valuation.review" | "valuation.approve";
type ValuationEvent =
  | { type: "ValuationEngagementCreated"; data: ValuationEngagementRecord }
  | { type: "ValuationSourceRegistered"; data: ValuationSourceRecord }
  | { type: "ValuationRunPrepared"; data: ValuationRunRecord }
  | { type: "ValuationSourceVerified"; data: ValuationSourceVerification }
  | { type: "ValuationRunExecuted"; data: ValuationRunExecution }
  | { type: "ValuationRunReviewed"; data: ValuationRunReview }
  | { type: "ValuationRunApproved"; data: ValuationRunApproval };

/**
 * Valuation & Risk (AVM-001). Separation of duties, enforced on recorded principals rather than roles alone:
 *  - a source is verified by someone other than the person who registered it;
 *  - a run is reviewed, and approved, by people other than whoever prepared or executed it;
 *  - approval binds the input, result and report hashes the approver saw; any other input is a new run.
 * Results never post to the ledger: an approved value is evidence for a journal someone else proposes and approves.
 */
export class ValuationService {
  constructor(private d: ValuationDeps) {}
  private now() { return (this.d.now ?? (() => new Date().toISOString()))(); }
  private async state(tenant: string, book: string, tx: TransactionSql): Promise<State> {
    return (await this.d.store.readStream(tenant, valuationStream(tenant, book), 0, tx)).reduce(evolve, empty());
  }
  private async scoped<T>(tenant: string, book: string, principal: string, action: Action,
    fn: (s: State, tx: TransactionSql) => Promise<T>): Promise<T> {
    const write = action !== "valuation.read";
    return this.d.store.tenantTx(tenant, async (tx) => {
      await this.d.guard.permit(tenant, principal, action, { book }, tx);
      if (write) {
        await this.d.assertPremium(tenant, tx);
        // Re-read authority after taking identity's licence/membership lock.
        await this.d.guard.permit(tenant, principal, action, { book }, tx);
      }
      await this.d.requireBook(tenant, book, tx);
      if (write) await tx`SELECT pg_advisory_xact_lock(hashtextextended(${valuationStream(tenant, book)}, 0))`;
      return fn(await this.state(tenant, book, tx), tx);
    });
  }
  private engagement(s: State, id: string) {
    const e = s.engagements.get(id);
    if (!e) throw new ValuationError("valuation_not_found", "This valuation engagement was not found in this book.", 404);
    return e;
  }
  private run(s: State, id: string, runId: string) {
    this.engagement(s, id);
    const r = s.runs.get(runId);
    if (!r || r.engagementId !== id) throw new ValuationError("run_not_found", "This run was not found in this engagement.", 404);
    return r;
  }
  private async append(tenant: string, book: string, principal: string, s: State, tx: TransactionSql, event: ValuationEvent) {
    await this.d.store.append("valuation", tenant, { streamId: valuationStream(tenant, book), expected: s.version, events: [event] }, { principal }, tx);
  }

  // ---------------------------------------------------------------- views
  private sourceView(s: State, src: ValuationSourceRecord, before = Infinity): ValuationSourceView {
    const ver = s.verifications.get(src.source.sourceId);
    const verifications = ver && ver.v < before ? [ver.rec] : [];
    return { ...src, verifications, state: verifications[0]?.outcome ?? "UNVERIFIED" };
  }
  private runView(s: State, r: ValuationRunRecord): ValuationRunView {
    const execution = s.executions.get(r.runId) ?? null, reviews = (s.reviews.get(r.runId) ?? []).map((x) => x.rec);
    const approvals = s.approvals.get(r.engagementId) ?? [], approval = approvals.find((a) => a.rec.runId === r.runId)?.rec ?? null;
    const current = approvals.at(-1)?.rec.runId === r.runId, last = reviews.at(-1);
    const state = approval ? (current ? "APPROVED" : "SUPERSEDED") : !execution ? "PREPARED" : !last ? "EXECUTED" : last.outcome === "accepted" ? "ACCEPTED" : "CHALLENGED";
    return { ...r, state, execution, reviews, approval };
  }
  /** The report content and its hash, as of `before` (an approval's stream position) or now. */
  private reportBody(s: State, run: ValuationRunRecord, before = Infinity) {
    const execution = s.executions.get(run.runId);
    if (!execution) throw new ValuationError("run_not_executed", "Execute the run before producing its report.");
    const body = {
      reportVersion: 1 as const, engagement: s.engagements.get(run.engagementId)!,
      sources: run.manifest.sourceIds.map((id) => this.sourceView(s, s.sources.get(id)!, before)),
      run, execution, reviews: (s.reviews.get(run.runId) ?? []).filter((x) => x.v < before).map((x) => x.rec),
    };
    return { body, reportHash: sha256(canonical(body)) };
  }

  async access(tenant: string, book: string, principal: string) {
    return this.scoped(tenant, book, principal, "valuation.read", async (_s, tx) => ({
      ...await this.d.access(tenant, tx), models: VALUATION_MODELS, stage: "controlled" as const, canReadArchive: true,
    }));
  }
  /** Access to existing records survives commercial expiry; membership/book permissions never do. */
  async list(tenant: string, book: string, principal: string) {
    return this.scoped(tenant, book, principal, "valuation.read", async (s) => [...s.engagements.values()]);
  }
  async detail(tenant: string, book: string, principal: string, id: string): Promise<ValuationDetail> {
    return this.scoped(tenant, book, principal, "valuation.read", async (s) => ({ engagement: this.engagement(s, id),
      sources: [...s.sources.values()].filter((x) => x.engagementId === id).map((x) => this.sourceView(s, x)),
      runs: [...s.runs.values()].filter((x) => x.engagementId === id).map((x) => this.runView(s, x)),
      approvedRunId: s.approvals.get(id)?.at(-1)?.rec.runId ?? null }));
  }
  async lineage(tenant: string, book: string, principal: string, id: string) {
    return this.scoped(tenant, book, principal, "valuation.read", async (s, tx) => {
      this.engagement(s, id);
      return (await this.d.store.readStream(tenant, valuationStream(tenant, book), 0, tx))
        .filter((e) => (e.data as { engagementId?: string }).engagementId === id);
    });
  }
  async report(tenant: string, book: string, principal: string, id: string, runId: string): Promise<ValuationReport> {
    return this.scoped(tenant, book, principal, "valuation.read", async (s) => {
      const run = this.run(s, id, runId), approved = (s.approvals.get(id) ?? []).find((a) => a.rec.runId === runId);
      const { body, reportHash } = this.reportBody(s, run, approved?.v ?? Infinity);
      const integrity = !approved ? "unapproved" : approved.rec.reportHash === reportHash ? "approved" : "approval_mismatch";
      return { ...body, reportHash, approval: approved?.rec ?? null, integrity };
    });
  }

  // ---------------------------------------------------------------- preparation
  async create(tenant: string, book: string, principal: string, input: unknown) {
    return this.scoped(tenant, book, principal, "valuation.prepare", async (s, tx) => {
      const i = CreateValuationEngagement.parse(input), mandateHash = sha256(canonical(i.mandate));
      const previous = s.engagements.get(i.engagementId);
      if (previous) {
        if (previous.mandateHash !== mandateHash) throw new ValuationError("idempotency_conflict", "This engagement ID already identifies a different mandate. Use a new ID for a new scope.");
        return previous;
      }
      const record: ValuationEngagementRecord = { ...i, bookId: book, mandateHash, status: "SCOPED", createdAt: this.now(), createdBy: principal };
      await this.append(tenant, book, principal, s, tx, { type: "ValuationEngagementCreated", data: record });
      return record;
    });
  }
  async registerSource(tenant: string, book: string, principal: string, id: string, input: unknown) {
    return this.scoped(tenant, book, principal, "valuation.prepare", async (s, tx) => {
      const e = this.engagement(s, id), source = ValuationSourceInput.parse(input);
      if (source.availableAsOf > e.mandate.informationCutoff) throw new ValuationError("future_information", "This source became available after the mandate's information cutoff.");
      const previous = s.sources.get(source.sourceId);
      if (previous) {
        if (previous.engagementId !== id || canonical(previous.source) !== canonical(source)) throw new ValuationError("idempotency_conflict", "This source ID already identifies different evidence. Register a new immutable version.");
        return previous;
      }
      const record: ValuationSourceRecord = { bookId: book, engagementId: id, source, verification: "UNVERIFIED", createdAt: this.now(), createdBy: principal };
      await this.append(tenant, book, principal, s, tx, { type: "ValuationSourceRegistered", data: record });
      return record;
    });
  }
  async prepareRun(tenant: string, book: string, principal: string, id: string, input: unknown) {
    return this.scoped(tenant, book, principal, "valuation.prepare", async (s, tx) => {
      const e = this.engagement(s, id), i = PrepareValuationRun.parse(input);
      const sourceIds = [...i.sourceIds].sort();
      const sources = sourceIds.map((sourceId) => {
        const source = s.sources.get(sourceId);
        if (!source || source.engagementId !== id) throw new ValuationError("source_not_found", "Every source must belong to this engagement.", 404);
        if (s.verifications.get(sourceId)?.rec.outcome === "REJECTED") throw new ValuationError("source_rejected", `${source.source.title} failed verification. Register a corrected version.`);
        return source.source;
      });
      for (const a of i.assumptions) {
        if (a.sourceId && !sourceIds.includes(a.sourceId)) throw new ValuationError("missing_assumption_source", `Include the source for assumption ${a.key} in the source pack.`);
        if (a.currency && a.currency !== e.mandate.currency) throw new ValuationError("currency_mismatch", "Convert monetary assumptions explicitly to the mandate currency before preparing a run.");
      }
      const model = VALUATION_MODELS.find((m) => m.method === i.method)!;
      const manifest = { schemaVersion: 1 as const, mandate: e.mandate, mandateHash: e.mandateHash,
        sourcePackHash: sha256(canonical(sources)), sourceIds, assumptions: [...i.assumptions].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
        method: i.method, modelVersion: model.version, scenarioVersion: i.scenarioVersion, seed: i.seed };
      const problems = checkInputs(manifest);
      if (problems.length) throw new ValuationError("invalid_model_inputs", problems.join(" "), 422);
      const inputHash = sha256(canonical(manifest)), previous = s.runs.get(i.runId);
      if (previous) {
        if (previous.engagementId !== id || previous.inputHash !== inputHash) throw new ValuationError("idempotency_conflict", "This run ID already identifies different inputs. Prepare a new run.");
        return previous;
      }
      const record: ValuationRunRecord = { bookId: book, engagementId: id, runId: i.runId, manifest, inputHash, status: "PREPARED", createdAt: this.now(), createdBy: principal };
      await this.append(tenant, book, principal, s, tx, { type: "ValuationRunPrepared", data: record });
      return record;
    });
  }

  // ---------------------------------------------------------------- verification, execution, review, approval
  /** A reviewer compares the document they hold with the declared hash. The outcome is final for that source version. */
  async verifySource(tenant: string, book: string, principal: string, id: string, sourceId: string, input: unknown) {
    return this.scoped(tenant, book, principal, "valuation.review", async (s, tx) => {
      this.engagement(s, id);
      const src = s.sources.get(sourceId), i = VerifyValuationSource.parse(input);
      if (!src || src.engagementId !== id) throw new ValuationError("source_not_found", "This source was not found in this engagement.", 404);
      const outcome = i.observedSha256 === src.source.declaredSha256 ? "VERIFIED" as const : "REJECTED" as const;
      const previous = s.verifications.get(sourceId)?.rec;
      if (previous) {
        if (previous.createdBy === principal && previous.observedSha256 === i.observedSha256 && previous.note === i.note) return previous;
        throw new ValuationError("source_already_verified", "This source version already has a verification outcome. Register a new version to change it.");
      }
      if (src.createdBy === principal) throw new ValuationError("same_person", "The person who registered a source cannot verify it.", 403);
      const record: ValuationSourceVerification = { bookId: book, engagementId: id, sourceId, outcome, declaredSha256: src.source.declaredSha256,
        observedSha256: i.observedSha256, note: i.note, createdAt: this.now(), createdBy: principal };
      await this.append(tenant, book, principal, s, tx, { type: "ValuationSourceVerified", data: record });
      return record;
    });
  }
  /** Deterministic: re-executing returns the recorded result rather than computing a second one. */
  async executeRun(tenant: string, book: string, principal: string, id: string, runId: string) {
    return this.scoped(tenant, book, principal, "valuation.run", async (s, tx) => {
      const run = this.run(s, id, runId), previous = s.executions.get(runId);
      if (previous) return previous;
      const model = VALUATION_MODELS.find((m) => m.version === run.manifest.modelVersion);
      if (!model?.executable) throw new ValuationError("model_unavailable", `Model ${run.manifest.modelVersion} is not available for execution.`);
      let computed;
      try { computed = runModel(run.manifest); } catch (e) {
        if (e instanceof ModelInputError) throw new ValuationError("invalid_model_inputs", e.message, 422);
        throw e;
      }
      const sources = run.manifest.sourceIds.map((sid) => s.sources.get(sid)!.source);
      const result = ValuationResult.parse({ ...computed, fairValue: assessFairValue(run.manifest, sources, computed) });
      const record: ValuationRunExecution = { bookId: book, engagementId: id, runId, inputHash: run.inputHash, modelVersion: model.version,
        engineVersion: ENGINE_VERSION, result, resultHash: sha256(canonical(result)), createdAt: this.now(), createdBy: principal };
      await this.append(tenant, book, principal, s, tx, { type: "ValuationRunExecuted", data: record });
      return record;
    });
  }
  async reviewRun(tenant: string, book: string, principal: string, id: string, runId: string, input: unknown) {
    return this.scoped(tenant, book, principal, "valuation.review", async (s, tx) => {
      const run = this.run(s, id, runId), i = ReviewValuationRun.parse(input), execution = s.executions.get(runId);
      const previous = [...s.reviews.values()].flat().find((r) => r.rec.reviewId === i.reviewId)?.rec;
      if (previous) {
        if (previous.runId !== runId || previous.createdBy !== principal || previous.outcome !== i.outcome || previous.comments !== i.comments || previous.resultHash !== i.resultHash)
          throw new ValuationError("idempotency_conflict", "This review ID already identifies a different review.");
        return previous;
      }
      if (!execution) throw new ValuationError("run_not_executed", "Execute the run before reviewing it.");
      if (i.resultHash !== execution.resultHash) throw new ValuationError("stale_result", "The result you reviewed is not this run's recorded result. Reload and review again.");
      if ((s.approvals.get(id) ?? []).some((a) => a.rec.runId === runId)) throw new ValuationError("already_approved", "This run is already approved; prepare a new run to change the value.");
      if (principal === run.createdBy || principal === execution.createdBy) throw new ValuationError("same_person", "Whoever prepared or executed a run cannot review it.", 403);
      const record: ValuationRunReview = { bookId: book, engagementId: id, runId, reviewId: i.reviewId, inputHash: run.inputHash, resultHash: execution.resultHash,
        outcome: i.outcome, comments: i.comments, createdAt: this.now(), createdBy: principal };
      await this.append(tenant, book, principal, s, tx, { type: "ValuationRunReviewed", data: record });
      return record;
    });
  }
  async approveRun(tenant: string, book: string, principal: string, id: string, runId: string, input: unknown) {
    return this.scoped(tenant, book, principal, "valuation.approve", async (s, tx) => {
      const run = this.run(s, id, runId), i = ApproveValuationRun.parse(input), execution = s.executions.get(runId);
      const approvals = s.approvals.get(id) ?? [], previous = approvals.find((a) => a.rec.runId === runId)?.rec;
      if (previous) {
        if (previous.createdBy !== principal || previous.resultHash !== i.resultHash || previous.reportHash !== i.reportHash || previous.statement !== i.statement)
          throw new ValuationError("already_approved", "This run is already approved.");
        return previous;
      }
      if (!execution) throw new ValuationError("run_not_executed", "Execute and review the run before approving it.");
      if (i.resultHash !== execution.resultHash) throw new ValuationError("stale_result", "The result you approved is not this run's recorded result. Reload and approve again.");
      if (principal === run.createdBy || principal === execution.createdBy) throw new ValuationError("same_person", "Whoever prepared or executed a run cannot approve it.", 403);
      const review = (s.reviews.get(runId) ?? []).at(-1)?.rec;
      if (!review || review.outcome !== "accepted" || review.resultHash !== execution.resultHash)
        throw new ValuationError("review_required", "An independent reviewer must accept this result before approval.");
      const pack = run.manifest.sourceIds.map((sid) => this.sourceView(s, s.sources.get(sid)!));
      if (fairValueRelevant(run.manifest.mandate)) {
        const unverified = pack.filter((x) => x.state !== "VERIFIED");
        if (unverified.length) throw new ValuationError("sources_unverified", `Fair value measurements need verified evidence. Not verified: ${unverified.map((x) => x.source.title).join(", ")}.`);
        const blockers = execution.result.fairValue?.blockers ?? [];
        if (blockers.length) throw new ValuationError("framework_blocked", blockers.join(" "));
      }
      const { reportHash } = this.reportBody(s, run);
      if (i.reportHash !== reportHash) throw new ValuationError("stale_report", "The report you approved has changed. Reload it and approve again.");
      const record: ValuationRunApproval = { bookId: book, engagementId: id, runId, inputHash: run.inputHash, resultHash: execution.resultHash, reportHash,
        reviewId: review.reviewId, supersedes: approvals.at(-1)?.rec.runId ?? null, statement: i.statement, createdAt: this.now(), createdBy: principal };
      await this.append(tenant, book, principal, s, tx, { type: "ValuationRunApproved", data: record });
      return record;
    });
  }
}
