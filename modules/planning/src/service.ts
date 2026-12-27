/**
 * Budgets, forecasts, scenarios, spending control and cost allocation (FIN-PLAN-01..03, FIN-COST-01). One stream per
 * book (`<tenant>/planning/<book>`).
 *
 *   Versions    a budget, a forecast or a scenario for a fiscal year, by account (and segment), month, driver and owner.
 *               Drafted, submitted, then approved by someone else; an approved version never changes. A revision is a
 *               new version that names the one it revises, so the original baseline is kept. Forecasts and scenarios
 *               never control spending, and no version can hold an actual: actuals are read from the ledger.
 *   Control     a spending request reserves against the current approved budget under the book's planning lock, so two
 *               requests can never both pass a hard limit. Available = budget − actual − open commitments − reserved.
 *               An approved request is a commitment; what the ledger recognises against it (lines carrying the
 *               dimension commitment=<id>) replaces its outstanding amount on the budget's consumption basis.
 *               An override needs its authority and a reason; an emergency one must be ratified by a date, and is
 *               escalated once that date has passed. Nothing here ever stops a liability being recorded.
 *   Transfers   move budget between lines with a reason, approved by someone else; the approved lines are unchanged.
 *   Allocation  cost pools, drivers and sequence by dimension; a run freezes the ledger position it used and holds when
 *               a driver is zero; an approved run feeds segment profitability (contribution and fully allocated).
 *   Pack        covenants and corrective actions with owners and dates, read by the management pack.
 */
import type { TransactionSql } from "postgres";
import { stableId, type Envelope, type EventData } from "@kuber/contracts";
import type { EventStore, ModuleGuard } from "@kuber/eventstore";
import type { BookState, GeneralLedger } from "@kuber/gl";
import { actualOf, allocate, consumedOf, keyOf, ledgerLines, monthOf, segmentResults, type AllocationRule, type Key, type RuleResult } from "./engine.ts";
import { accuracy, forecastLines, hashOf, monthEnd, snapshotOf, versionLines, type Driver, type Exclusion, type ForecastLine, type Overlay } from "./forecast.ts";
import { bridge, narrative, totals, type BridgeLine, type Component, type Explanation, type ModelLine, type Quantities } from "./bridge.ts";

export class PlanningError extends Error {
  constructor(public code: string, message: string, public status = 409) { super(message); }
}
export const planningStream = (tenant: string, book: string) => `${tenant}/planning/${book}`;

type Line = EventData<"PlanLinesSet">["lines"][number];
export interface Version extends Omit<EventData<"PlanVersionCreated">, "bookId"> {
  status: "draft" | "submitted" | "approved" | "rejected"; lines: Line[]; preparedBy: string; submittedBy: string | null;
  decidedBy: string | null; note: string | null; approvalSeq: number | null;
}
type Transfer = EventData<"BudgetTransferRequested"> & { status: "pending" | "approved" | "rejected"; by: string; decidedBy: string | null; note: string | null };
export type Request = EventData<"SpendRequested"> & { status: "requested" | "approved" | "rejected" | "closed"; by: string; decidedBy: string | null; note: string | null;
  ratified: { by: string; note: string } | null; closedReason: string | null };
type Run = EventData<"AllocationRunPrepared"> & { by: string; decision: { approved: boolean; by: string; note: string } | null };
export interface PlanningState {
  version: number; versions: Map<string, Version>; transfers: Map<string, Transfer>; requests: Map<string, Request>;
  rules: Map<string, AllocationRule>; runs: Map<string, Run>; covenants: Map<string, EventData<"CovenantSet">>; actions: Map<string, EventData<"ManagementActionSet"> & { by: string }>;
  approvals: number;
  forecasts: Map<string, Omit<EventData<"ForecastBuilt">, "bookId"> & { by: string }>; exclusions: Map<string, EventData<"ForecastExclusionSet"> & { by: string }>;
  models: Map<string, BridgeModel>; bridgeRuns: Map<string, EventData<"BridgeRunPrepared"> & { by: string }>; explanations: (EventData<"BridgeExplained"> & { by: string })[];
}
export interface BridgeModel { modelId: string; name: string; lines: ModelLine[]; status: "draft" | "approved" | "rejected"; preparedBy: string; decidedBy: string | null; note: string | null }
const empty = (): PlanningState => ({ version: 0, versions: new Map(), transfers: new Map(), requests: new Map(), rules: new Map(), runs: new Map(), covenants: new Map(), actions: new Map(), approvals: 0,
  forecasts: new Map(), exclusions: new Map(), models: new Map(), bridgeRuns: new Map(), explanations: [] });

function evolve(s: PlanningState, e: Envelope): PlanningState {
  const n = { ...s, version: e.streamVersion }, who = e.meta.principal;
  const setV = (id: string, f: (v: Version) => Version) => { const v = s.versions.get(id); if (v) n.versions = new Map(s.versions).set(id, f(v)); };
  const setR = (id: string, f: (r: Request) => Request) => { const r = s.requests.get(id); if (r) n.requests = new Map(s.requests).set(id, f(r)); };
  switch (e.type) {
    case "PlanVersionCreated": { const { bookId: _b, ...d } = e.data as EventData<"PlanVersionCreated">; n.versions = new Map(s.versions).set(d.versionId, { ...d, status: "draft", lines: [], preparedBy: who, submittedBy: null, decidedBy: null, note: null, approvalSeq: null }); break; }
    case "PlanLinesSet": { const d = e.data as EventData<"PlanLinesSet">; setV(d.versionId, (v) => ({ ...v, lines: d.lines, status: "draft" })); break; }
    case "PlanSubmitted": { const d = e.data as EventData<"PlanSubmitted">; setV(d.versionId, (v) => ({ ...v, status: "submitted", submittedBy: who })); break; }
    case "PlanWithdrawn": { const d = e.data as EventData<"PlanWithdrawn">; setV(d.versionId, (v) => ({ ...v, status: "draft", submittedBy: null, note: `Withdrawn by ${who}: ${d.reason}` })); break; }
    case "PlanDecided": { const d = e.data as EventData<"PlanDecided">; if (d.approved) n.approvals = s.approvals + 1;
      setV(d.versionId, (v) => ({ ...v, status: d.approved ? "approved" : "rejected", decidedBy: who, note: d.note, approvalSeq: d.approved ? n.approvals : null })); break; }
    case "BudgetTransferRequested": { const d = e.data as EventData<"BudgetTransferRequested">; n.transfers = new Map(s.transfers).set(d.transferId, { ...d, status: "pending", by: who, decidedBy: null, note: null }); break; }
    case "BudgetTransferDecided": { const d = e.data as EventData<"BudgetTransferDecided">, t = s.transfers.get(d.transferId);
      if (t) n.transfers = new Map(s.transfers).set(d.transferId, { ...t, status: d.approved ? "approved" : "rejected", decidedBy: who, note: d.note }); break; }
    case "SpendRequested": { const d = e.data as EventData<"SpendRequested">; n.requests = new Map(s.requests).set(d.requestId, { ...d, status: "requested", by: who, decidedBy: null, note: null, ratified: null, closedReason: null }); break; }
    case "SpendDecided": { const d = e.data as EventData<"SpendDecided">; setR(d.requestId, (r) => ({ ...r, status: d.approved ? "approved" : "rejected", decidedBy: who, note: d.note })); break; }
    case "SpendRatified": { const d = e.data as EventData<"SpendRatified">; setR(d.requestId, (r) => ({ ...r, ratified: { by: who, note: d.note } })); break; }
    case "CommitmentClosed": { const d = e.data as EventData<"CommitmentClosed">; setR(d.requestId, (r) => ({ ...r, status: "closed", closedReason: d.reason })); break; }
    case "AllocationRuleSet": { const { bookId: _b, ...d } = e.data as EventData<"AllocationRuleSet">; n.rules = new Map(s.rules).set(d.ruleId, d); break; }
    case "AllocationRunPrepared": { const d = e.data as EventData<"AllocationRunPrepared">; n.runs = new Map(s.runs).set(d.runId, { ...d, by: who, decision: null }); break; }
    case "AllocationRunDecided": { const d = e.data as EventData<"AllocationRunDecided">, r = s.runs.get(d.runId);
      if (r) n.runs = new Map(s.runs).set(d.runId, { ...r, decision: { approved: d.approved, by: who, note: d.note } }); break; }
    case "CovenantSet": { const d = e.data as EventData<"CovenantSet">; n.covenants = new Map(s.covenants).set(d.covenantId, d); break; }
    case "ManagementActionSet": { const d = e.data as EventData<"ManagementActionSet">; n.actions = new Map(s.actions).set(d.actionId, { ...d, by: who }); break; }
    case "ForecastBuilt": { const { bookId: _b, ...d } = e.data as EventData<"ForecastBuilt">; n.forecasts = new Map(s.forecasts).set(d.versionId, { ...d, by: who }); break; }
    case "ForecastExclusionSet": { const d = e.data as EventData<"ForecastExclusionSet">; n.exclusions = new Map(s.exclusions).set(d.exclusionId, { ...d, by: who }); break; }
    case "BridgeModelSet": { const d = e.data as EventData<"BridgeModelSet">; n.models = new Map(s.models).set(d.modelId, { modelId: d.modelId, name: d.name, lines: d.lines, status: "draft", preparedBy: who, decidedBy: null, note: null }); break; }
    case "BridgeModelDecided": { const d = e.data as EventData<"BridgeModelDecided">, m = s.models.get(d.modelId);
      if (m) n.models = new Map(s.models).set(d.modelId, { ...m, status: d.approved ? "approved" : "rejected", decidedBy: who, note: d.note }); break; }
    case "BridgeRunPrepared": { const d = e.data as EventData<"BridgeRunPrepared">; n.bridgeRuns = new Map(s.bridgeRuns).set(d.runId, { ...d, by: who }); break; }
    case "BridgeExplained": n.explanations = [...s.explanations, { ...(e.data as EventData<"BridgeExplained">), by: who }]; break;
  }
  return n;
}

/**
 * `released`: what has been released from each commitment outside planning (FIN-PRC-01: the value of purchase order
 * quantity cancelled against a requisition), read when the control position is computed so it is never stored twice.
 */
export interface PlanningDeps { store: EventStore; gl: GeneralLedger; guard: ModuleGuard; clock: () => string; released?: (tenant: string, book: string) => Promise<Map<string, bigint>> }
const fail = (code: string, message: string, status = 409): never => { throw new PlanningError(code, message, status); };
const rs = (v: bigint | string) => { const p = BigInt(v), a = p < 0n ? -p : p; return `${p < 0n ? "-" : ""}₹${(a / 100n).toLocaleString("en-IN")}`; };
const monthsIn = (from: string, to: string) => { const out: string[] = []; let [y, m] = from.slice(0, 7).split("-").map(Number) as [number, number]; const end = to.slice(0, 7);
  for (;;) { const k = `${y}-${String(m).padStart(2, "0")}`; if (k > end) break; out.push(k); m++; if (m > 12) { m = 1; y++; } } return out; };

export type VersionInput = Omit<EventData<"PlanVersionCreated">, "bookId" | "versionId"> & { versionId?: string };

export class PlanningService {
  constructor(private d: PlanningDeps) {}

  async state(tenant: string, book: string, tx?: TransactionSql) {
    return (await this.d.store.readStream(tenant, planningStream(tenant, book), 0, tx)).reduce(evolve, empty());
  }
  private async can(tenant: string, principal: string, action: string, book: string, t: TransactionSql) {
    try { await this.d.guard.permit(tenant, principal, action, { book }, t); return true; } catch { return false; }
  }
  private async run(tenant: string, book: string, principal: string, action: string, decide: (s: PlanningState, t: TransactionSql) => Promise<{ type: string; data: unknown }[]> | { type: string; data: unknown }[]) {
    return this.d.store.tenantTx(tenant, async (t) => {
      await this.d.guard.permit(tenant, principal, action, { book }, t);
      const stream = planningStream(tenant, book);
      await t`SELECT pg_advisory_xact_lock(hashtextextended(${stream}, 0))`;
      const s = await this.state(tenant, book, t);
      const events = await decide(s, t);
      if (!events.length) return s;
      const written = await this.d.store.append("planning", tenant, { streamId: stream, expected: s.version, events: events as never }, { principal }, t);
      return written.reduce(evolve, s);
    });
  }
  private async book(tenant: string, book: string) {
    const gl = await this.d.gl.state(tenant, book);
    if (!gl.exists) fail("no_book", `no book ${book}`, 404);
    return gl;
  }

  // ---------------------------------------------------------------- versions (FIN-PLAN-01)
  async createVersion(tenant: string, book: string, principal: string, i: VersionInput) {
    if (i.fiscalYearFrom > i.fiscalYearTo) fail("bad_period", "the fiscal year starts after it ends", 400);
    if (i.kind !== "budget" && i.control !== "none") fail("bad_control", "only a budget controls spending; a forecast or a scenario has control none", 400);
    const versionId = i.versionId ?? stableId("plan", `${tenant}/${book}/${i.kind}/${i.fiscalYearFrom}/${i.name}`);
    const s = await this.run(tenant, book, principal, "budget.manage", (st) => {
      if (st.versions.has(versionId)) fail("exists", `version ${versionId} already exists`);
      if (i.revises) {
        const r = st.versions.get(i.revises) ?? fail("no_version", `no version ${i.revises} to revise`, 404);
        if (r.kind !== i.kind) fail("bad_revision", `a ${i.kind} cannot revise a ${r.kind}`, 400);
        if (r.status !== "approved") fail("bad_revision", "only an approved version is revised; change a draft directly");
        if (r.fiscalYearFrom !== i.fiscalYearFrom) fail("bad_revision", "a revision covers the same fiscal year", 400);
      }
      const { versionId: _x, ...rest } = i;
      return [{ type: "PlanVersionCreated", data: { ...rest, versionId, bookId: book } }];
    });
    return s.versions.get(versionId)!;
  }

  async setLines(tenant: string, book: string, principal: string, versionId: string, lines: Line[]) {
    const gl = await this.book(tenant, book);
    const s = await this.run(tenant, book, principal, "budget.manage", (st) => {
      const v = st.versions.get(versionId) ?? fail("no_version", `no version ${versionId}`, 404);
      if (v.status === "approved") fail("approved", `${v.name} is approved and cannot change: prepare a revision`);
      if (v.status === "submitted") fail("submitted", `${v.name} is waiting for approval; it changes only if it is rejected`);
      const seen = new Set<string>();
      for (const l of lines) {
        const a = gl.accounts.get(l.accountId);
        if (!a || a.isGroupAccount) fail("bad_account", `no postable account ${l.accountId}`, 400);
        if (!["income", "expense", "asset"].includes(a!.nature) || a!.isCashLike) fail("bad_account", `${l.accountId} is not an income, expense or capital (asset) account`, 400);
        if (l.segment && !v.dimension) fail("bad_segment", `${v.name} has no dimension, so its lines have no segment`, 400);
        const m = `${l.month}-01`;
        if (m < v.fiscalYearFrom.slice(0, 7) + "-01" || m > v.fiscalYearTo) fail("bad_month", `${l.month} is outside the fiscal year`, 400);
        if (BigInt(l.amount) < 0n) fail("bad_amount", "a plan amount is zero or more in the account's natural direction", 400);
        const k = `${keyOf(l)}|${l.month}`;
        if (seen.has(k)) fail("duplicate_line", `${l.accountId}${l.segment ? ` / ${l.segment}` : ""} ${l.month} appears twice`, 400);
        seen.add(k);
      }
      return [{ type: "PlanLinesSet", data: { versionId, bookId: book, lines } }];
    });
    return s.versions.get(versionId)!;
  }

  async submit(tenant: string, book: string, principal: string, versionId: string) {
    const s = await this.run(tenant, book, principal, "budget.manage", (st) => {
      const v = st.versions.get(versionId) ?? fail("no_version", `no version ${versionId}`, 404);
      if (v.status !== "draft" && v.status !== "rejected") fail("not_draft", `${v.name} is ${v.status}`);
      if (!v.lines.length) fail("empty", `${v.name} has no lines`, 400);
      return [{ type: "PlanSubmitted", data: { versionId, bookId: book } }];
    });
    return s.versions.get(versionId)!;
  }

  /** Takes a submitted version back to draft before it is decided: only its preparer or submitter, with a reason. */
  async withdraw(tenant: string, book: string, principal: string, versionId: string, reason: string) {
    const s = await this.run(tenant, book, principal, "budget.manage", (st) => {
      const v = st.versions.get(versionId) ?? fail("no_version", `no version ${versionId}`, 404);
      if (v.status !== "submitted") fail("not_submitted", `${v.name} is ${v.status}; only a version waiting for approval is withdrawn`);
      if (v.preparedBy !== principal && v.submittedBy !== principal) fail("not_preparer", `only the person who prepared or submitted ${v.name} withdraws it; ask an approver to reject it instead`, 403);
      return [{ type: "PlanWithdrawn", data: { versionId, bookId: book, reason: reason.trim() } }];
    });
    return s.versions.get(versionId)!;
  }

  async decide(tenant: string, book: string, principal: string, versionId: string, approved: boolean, note: string) {
    const s = await this.run(tenant, book, principal, "budget.approve", (st) => {
      const v = st.versions.get(versionId) ?? fail("no_version", `no version ${versionId}`, 404);
      if (v.status !== "submitted") fail("not_submitted", `${v.name} is ${v.status}; only a submitted version is approved`);
      if (v.preparedBy === principal || v.submittedBy === principal) fail("maker_checker", "maker-checker: the person who prepared or submitted a version does not approve it", 403);
      return [{ type: "PlanDecided", data: { versionId, bookId: book, approved, note } }];
    });
    return s.versions.get(versionId)!;
  }

  /** The approved version of a kind in force for a fiscal year: the most recently approved one. */
  current(s: PlanningState, kind: "budget" | "forecast", date: string) {
    return [...s.versions.values()].filter((v) => v.kind === kind && v.status === "approved" && v.fiscalYearFrom <= date && date <= v.fiscalYearTo)
      .sort((a, b) => (b.approvalSeq ?? 0) - (a.approvalSeq ?? 0))[0] ?? null;
  }
  /** The first approved version of a revision chain: the original baseline. */
  baseline(s: PlanningState, v: Version) {
    let b = v;
    while (b.revises) { const p = s.versions.get(b.revises); if (!p) break; b = p; }
    return b;
  }

  /** A version's lines plus its approved transfers, by key (optionally only the months of a period). */
  budgetByKey(s: PlanningState, v: Version, months?: Set<string>) {
    const m = new Map<string, { key: Key; amount: bigint; owner: string | null }>();
    const add = (k: Key, amt: bigint, owner: string | null) => { const id = keyOf(k), x = m.get(id); if (x) x.amount += amt; else m.set(id, { key: { accountId: k.accountId, segment: k.segment }, amount: amt, owner }); };
    for (const l of v.lines) if (!months || months.has(l.month)) add(l, BigInt(l.amount), l.owner);
    if (!months) for (const t of s.transfers.values()) if (t.versionId === v.versionId && t.status === "approved") {
      add({ accountId: t.fromAccountId, segment: t.fromSegment }, -BigInt(t.amount), null);
      add({ accountId: t.toAccountId, segment: t.toSegment }, BigInt(t.amount), null);
    }
    return m;
  }

  /** Budget, actual, open commitments, reservations and what is available for every key of a budget version. */
  control(s: PlanningState, gl: BookState, v: Version, released: Map<string, bigint> = new Map()) {
    const lines = this.budgetByKey(s, v);
    const reqs = [...s.requests.values()].filter((r) => r.versionId === v.versionId);
    for (const r of reqs) { const id = keyOf(r); if (!lines.has(id)) lines.set(id, { key: { accountId: r.accountId, segment: r.segment }, amount: 0n, owner: null }); }
    const rows = [...lines.entries()].map(([id, x]) => {
      const actual = actualOf(gl, x.key, v.fiscalYearFrom, v.fiscalYearTo, v.dimension, v.basis);
      let committed = 0n, reserved = 0n, consumed = 0n;
      for (const r of reqs) {
        if (keyOf(r) !== id) continue;
        if (r.status === "requested") reserved += BigInt(r.amount);
        if (r.status === "approved") {
          const c = consumedOf(gl, r.requestId, r.accountId, v.basis);
          const rel = released.get(r.requestId) ?? 0n, open = BigInt(r.amount) - c - rel;
          consumed += c;
          committed += open > 0n ? open : 0n;
        }
      }
      return { key: x.key, accountId: x.key.accountId, segment: x.key.segment, owner: x.owner, budget: x.amount.toString(), actual: actual.toString(), consumedByCommitments: consumed.toString(),
        committed: committed.toString(), reserved: reserved.toString(), available: (x.amount - actual - committed - reserved).toString() };
    });
    return rows.sort((a, b) => a.accountId.localeCompare(b.accountId) || (a.segment ?? "").localeCompare(b.segment ?? ""));
  }
  private releasedOf(tenant: string, book: string) { return this.d.released ? this.d.released(tenant, book) : Promise.resolve(new Map<string, bigint>()); }
  private availableFor(s: PlanningState, gl: BookState, v: Version, k: Key, released: Map<string, bigint>) {
    const rows = this.control(s, gl, v, released);
    return rows.find((r) => keyOf(r.key) === keyOf(k)) ?? rows.find((r) => r.accountId === k.accountId && r.segment === null && k.segment !== null) ?? null;
  }

  async view(tenant: string, book: string, principal: string, on?: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    const today = on ?? this.d.clock();
    const [gl, s, released] = await Promise.all([this.book(tenant, book), this.state(tenant, book), this.releasedOf(tenant, book)]);
    const budget = this.current(s, "budget", today), forecast = this.current(s, "forecast", today);
    const base = budget ? this.baseline(s, budget) : null;
    const baseBy = base ? this.budgetByKey(s, { ...base, versionId: "__baseline__" }) : null;
    const fcBy = forecast ? this.budgetByKey(s, forecast) : null;
    const rows = budget ? this.control(s, gl, budget, released).map((r) => ({ ...r, baseline: (baseBy?.get(keyOf(r.key))?.amount ?? 0n).toString(),
      forecast: fcBy ? (fcBy.get(keyOf(r.key))?.amount ?? 0n).toString() : null, income: gl.accounts.get(r.accountId)?.nature === "income",
      overspent: gl.accounts.get(r.accountId)?.nature !== "income" && BigInt(r.available) < 0n })) : [];
    const requests = [...s.requests.values()].map((r) => ({ ...r, overdueRatification: r.authority === "emergency" && !r.ratified && r.status !== "rejected" && !!r.ratifyBy && r.ratifyBy < today }));
    return {
      today, budget: budget && summary(budget), forecast: forecast && summary(forecast), baseline: base && summary(base), rows,
      versions: [...s.versions.values()].map((v) => ({ ...summary(v), lines: v.lines, current: v.versionId === budget?.versionId || v.versionId === forecast?.versionId,
        superseded: v.status === "approved" && v.kind !== "scenario" && v.versionId !== budget?.versionId && v.versionId !== forecast?.versionId && v.fiscalYearFrom <= today && today <= v.fiscalYearTo })),
      transfers: [...s.transfers.values()], requests,
      escalations: requests.filter((r) => r.overdueRatification).map((r) => ({ requestId: r.requestId, description: r.description, amount: r.amount, ratifyBy: r.ratifyBy, by: r.by })),
    };
  }

  /**
   * One version as a table: a row per account (and segment), a column per month of its fiscal year, with the
   * same months of a reference year of actuals beside it. The reference is the fiscal year before the version's;
   * when that year has not ended yet, the latest fiscal year that has, so the comparison is always a whole year.
   */
  async versionTable(tenant: string, book: string, principal: string, versionId: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    const [gl, s] = await Promise.all([this.book(tenant, book), this.state(tenant, book)]);
    const v = s.versions.get(versionId) ?? fail("no_version", `no version ${versionId}`, 404);
    const months = monthsOf(v.fiscalYearFrom, v.fiscalYearTo);
    const today = this.d.clock();
    let shift = 1;                                             // years back for the reference
    while (shift < 10 && addYears(v.fiscalYearTo, -shift) >= today) shift++;
    const refFrom = addYears(v.fiscalYearFrom, -shift), refTo = addYears(v.fiscalYearTo, -shift);
    const refMonths = monthsOf(refFrom, refTo);
    const actual = new Map<string, bigint>();
    for (const w of ledgerLines(gl, refFrom, refTo, v.dimension)) {
      const a = gl.accounts.get(w.accountId);
      if (!a || !["income", "expense", "asset"].includes(a.nature) || a.isCashLike) continue;
      // Capital spending only: receivables, inventory and other working-capital assets are not budget lines.
      if (a.nature === "asset" && (a.isControl || a.subledgerType || !v.lines.some((l) => l.accountId === w.accountId))) continue;
      const k = `${keyOf(w)}|${monthOf(w.date)}`;
      actual.set(k, (actual.get(k) ?? 0n) + w.amount);
    }
    const plan = new Map<string, bigint>();
    for (const l of v.lines) { const k = `${keyOf(l)}|${l.month}`; plan.set(k, (plan.get(k) ?? 0n) + BigInt(l.amount)); }
    const keys = new Map<string, { accountId: string; segment: string | null }>();
    for (const l of v.lines) keys.set(keyOf(l), { accountId: l.accountId, segment: l.segment });
    for (const k of actual.keys()) { const [accountId, segment] = splitKey(k.slice(0, k.lastIndexOf("|"))); if (!keys.has(keyOf({ accountId, segment }))) keys.set(keyOf({ accountId, segment }), { accountId, segment }); }
    const nature = (id: string) => gl.accounts.get(id)?.nature ?? "expense";
    const rows = [...keys.values()].map((k) => {
      const p = months.map((m) => plan.get(`${keyOf(k)}|${m}`) ?? 0n), r = refMonths.map((m) => actual.get(`${keyOf(k)}|${m}`) ?? 0n);
      const pt = p.reduce((a, b) => a + b, 0n), rt = r.reduce((a, b) => a + b, 0n);
      return { accountId: k.accountId, segment: k.segment, name: gl.accounts.get(k.accountId)?.name ?? k.accountId, nature: nature(k.accountId),
        owner: v.lines.find((l) => keyOf(l) === keyOf(k))?.owner ?? null, driver: v.lines.find((l) => keyOf(l) === keyOf(k))?.driver ?? null,
        plan: p.map(String), reference: r.map(String), planTotal: pt.toString(), referenceTotal: rt.toString(), planned: pt !== 0n };
    }).sort((a, b) => order(a.nature) - order(b.nature) || a.name.localeCompare(b.name) || (a.segment ?? "").localeCompare(b.segment ?? ""));
    const sum = (n: string, f: "plan" | "reference") => months.map((_, i) => rows.filter((r) => r.nature === n).reduce((t, r) => t + BigInt(r[f][i]!), 0n));
    const inc = sum("income", "plan"), exp = sum("expense", "plan"), cap = sum("asset", "plan");
    const rInc = sum("income", "reference"), rExp = sum("expense", "reference");
    const total = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n).toString();
    return {
      version: { ...summary(v), submittedBy: v.submittedBy }, months, reference: { from: refFrom, to: refTo, months: refMonths },
      rows,
      totals: { income: inc.map(String), expense: exp.map(String), capital: cap.map(String), net: inc.map((x, i) => (x - exp[i]!).toString()),
        referenceIncome: rInc.map(String), referenceExpense: rExp.map(String), referenceNet: rInc.map((x, i) => (x - rExp[i]!).toString()),
        incomeTotal: total(inc), expenseTotal: total(exp), capitalTotal: total(cap), netTotal: (BigInt(total(inc)) - BigInt(total(exp))).toString(),
        referenceIncomeTotal: total(rInc), referenceExpenseTotal: total(rExp), referenceNetTotal: (BigInt(total(rInc)) - BigInt(total(rExp))).toString() },
      monthsPlanned: months.filter((_, i) => rows.some((r) => r.plan[i] !== "0")).length,
    };
  }

  // ---------------------------------------------------------------- transfers (FIN-PLAN-03)
  async requestTransfer(tenant: string, book: string, principal: string, t: Omit<EventData<"BudgetTransferRequested">, "bookId" | "transferId">) {
    if (BigInt(t.amount) <= 0n) fail("bad_amount", "a transfer moves a positive amount", 400);
    const gl = await this.book(tenant, book), released = await this.releasedOf(tenant, book);
    const transferId = stableId("budget-transfer", `${tenant}/${book}/${t.versionId}/${this.d.clock()}/${keyOf({ accountId: t.fromAccountId, segment: t.fromSegment })}/${keyOf({ accountId: t.toAccountId, segment: t.toSegment })}/${t.amount}/${t.reason}`);
    await this.run(tenant, book, principal, "budget.manage", (st) => {
      const v = st.versions.get(t.versionId) ?? fail("no_version", `no version ${t.versionId}`, 404);
      if (v.kind !== "budget" || v.status !== "approved") fail("not_budget", "budget is transferred only within an approved budget");
      if (!gl.accounts.has(t.toAccountId)) fail("bad_account", `no account ${t.toAccountId}`, 400);
      const from = this.control(st, gl, v, released).find((r) => keyOf(r.key) === keyOf({ accountId: t.fromAccountId, segment: t.fromSegment }));
      if (!from) fail("no_line", `${t.fromAccountId} has no budget to transfer`, 400);
      if (BigInt(from!.available) < BigInt(t.amount)) fail("insufficient", `only ${rs(from!.available)} is available on ${t.fromAccountId}${t.fromSegment ? ` / ${t.fromSegment}` : ""}`);
      if (st.transfers.has(transferId)) return [];
      return [{ type: "BudgetTransferRequested", data: { ...t, transferId, bookId: book } }];
    });
    return transferId;
  }
  async decideTransfer(tenant: string, book: string, principal: string, transferId: string, approved: boolean, note: string) {
    const gl = await this.book(tenant, book), released = await this.releasedOf(tenant, book);
    const s = await this.run(tenant, book, principal, "budget.approve", (st) => {
      const t = st.transfers.get(transferId) ?? fail("no_transfer", `no transfer ${transferId}`, 404);
      if (t.status !== "pending") fail("decided", `the transfer is ${t.status}`);
      if (t.by === principal) fail("maker_checker", "maker-checker: the person who asked for a transfer does not approve it", 403);
      if (approved) {
        const v = st.versions.get(t.versionId)!;
        const from = this.control(st, gl, v, released).find((r) => keyOf(r.key) === keyOf({ accountId: t.fromAccountId, segment: t.fromSegment }));
        if (!from || BigInt(from.available) < BigInt(t.amount)) fail("insufficient", "the source line no longer has that much available");
      }
      return [{ type: "BudgetTransferDecided", data: { transferId, bookId: book, approved, note } }];
    });
    return s.transfers.get(transferId)!;
  }

  // ---------------------------------------------------------------- spending control (FIN-PLAN-02/03)
  async requestSpend(tenant: string, book: string, principal: string, i: { accountId: string; segment: string | null; amount: string; date: string; description: string; partyId: string | null;
    override?: { reason: string } | null; emergency?: { reason: string; ratifyBy: string } | null; requestId?: string }) {
    if (BigInt(i.amount) <= 0n) fail("bad_amount", "a request is for a positive amount", 400);
    if (i.override && i.emergency) fail("bad_override", "an override is either authorised now or an emergency ratified later, not both", 400);
    if (i.emergency && i.emergency.ratifyBy < i.date) fail("bad_override", "the ratification date is on or after the request", 400);
    const gl = await this.book(tenant, book), released = await this.releasedOf(tenant, book);
    const acc = gl.accounts.get(i.accountId);
    if (!acc || !(acc.nature === "expense" || (acc.nature === "asset" && !acc.isCashLike))) fail("bad_account", `${i.accountId} is not an expense or capital account`, 400);
    const requestId = i.requestId ?? stableId("spend", `${tenant}/${book}/${principal}/${this.d.clock()}/${i.accountId}/${i.segment ?? ""}/${i.amount}/${i.description}`);
    const s = await this.run(tenant, book, principal, "spend.request", async (st, t) => {
      if (st.requests.has(requestId)) return [];
      const v = this.current(st, "budget", i.date) ?? fail("no_budget", `no approved budget covers ${i.date}: an unapproved version cannot authorise spending`);
      const row = this.availableFor(st, gl, v!, i, released);
      const available = row ? BigInt(row.available) : 0n;
      const over = BigInt(i.amount) > available;
      let authority: "within" | "override" | "emergency" = "within";
      if (over && v!.control === "hard") {
        if (i.override) {
          if (!(await this.can(tenant, principal, "budget.override", book, t))) fail("no_authority", `${rs(i.amount)} is more than the ${rs(available)} available and you have no authority to override the budget`, 403);
          authority = "override";
        } else if (i.emergency) authority = "emergency";
        else fail("over_budget", `${rs(i.amount)} is more than the ${rs(available)} available on ${i.accountId}${i.segment ? ` / ${i.segment}` : ""} (hard limit)`);
      } else if (i.emergency) authority = "emergency";
      const segment = row && row.segment === null && i.segment !== null && keyOf(row.key) !== keyOf(i) ? null : i.segment;
      return [{ type: "SpendRequested", data: { requestId, bookId: book, versionId: v!.versionId, accountId: i.accountId, segment, amount: i.amount, date: i.date, description: i.description,
        partyId: i.partyId, availableBefore: available.toString(), overBudget: over, authority,
        overrideReason: i.override?.reason ?? i.emergency?.reason ?? null, ratifyBy: i.emergency?.ratifyBy ?? null } }];
    });
    return s.requests.get(requestId)!;
  }
  async decideSpend(tenant: string, book: string, principal: string, requestId: string, approved: boolean, note: string) {
    const s = await this.run(tenant, book, principal, "budget.approve", (st) => {
      const r = st.requests.get(requestId) ?? fail("no_request", `no request ${requestId}`, 404);
      if (r.status !== "requested") fail("decided", `the request is ${r.status}`);
      if (r.by === principal) fail("maker_checker", "maker-checker: the requester does not approve their own request", 403);
      return [{ type: "SpendDecided", data: { requestId, bookId: book, approved, note } }];
    });
    return s.requests.get(requestId)!;
  }
  async ratify(tenant: string, book: string, principal: string, requestId: string, note: string) {
    const s = await this.run(tenant, book, principal, "budget.override", (st) => {
      const r = st.requests.get(requestId) ?? fail("no_request", `no request ${requestId}`, 404);
      if (r.authority !== "emergency") fail("not_emergency", "only an emergency request is ratified");
      if (r.ratified) return [];
      if (r.by === principal) fail("maker_checker", "maker-checker: the requester does not ratify their own emergency spend", 403);
      return [{ type: "SpendRatified", data: { requestId, bookId: book, note } }];
    });
    return s.requests.get(requestId)!;
  }
  async closeCommitment(tenant: string, book: string, principal: string, requestId: string, reason: string) {
    const s = await this.run(tenant, book, principal, "budget.manage", (st) => {
      const r = st.requests.get(requestId) ?? fail("no_request", `no request ${requestId}`, 404);
      if (r.status !== "approved") fail("not_open", `the request is ${r.status}`);
      return [{ type: "CommitmentClosed", data: { requestId, bookId: book, reason } }];
    });
    return s.requests.get(requestId)!;
  }

  // ---------------------------------------------------------------- cost allocation (FIN-COST-01)
  async setRule(tenant: string, book: string, principal: string, r: Omit<AllocationRule, "ruleId"> & { ruleId?: string }) {
    const gl = await this.book(tenant, book);
    for (const a of r.accounts) if (gl.accounts.get(a)?.nature !== "expense") fail("bad_account", `${a} is not an expense account`, 400);
    if (r.drivers.some((d) => d.segment === r.source)) fail("bad_driver", "a pool is not allocated back to its own source", 400);
    if (new Set(r.drivers.map((d) => d.segment)).size !== r.drivers.length) fail("bad_driver", "each target appears once", 400);
    for (const d of r.drivers) if (!/^\d+(\.\d{1,6})?$/.test(d.quantity)) fail("bad_driver", `${d.segment}: a driver is zero or more, up to six decimals`, 400);
    const ruleId = r.ruleId ?? stableId("alloc-rule", `${tenant}/${book}/${r.dimension}/${r.name}`);
    const s = await this.run(tenant, book, principal, "budget.manage", () => [{ type: "AllocationRuleSet", data: { ...r, ruleId, bookId: book } }]);
    return s.rules.get(ruleId)!;
  }
  async prepareRun(tenant: string, book: string, principal: string, dimension: string, from: string, to: string) {
    if (from > to) fail("bad_period", "the period starts after it ends", 400);
    const gl = await this.book(tenant, book);
    let runId = "";
    const s = await this.run(tenant, book, principal, "budget.manage", (st) => {
      const rules = [...st.rules.values()].filter((r) => r.dimension === dimension && r.active);
      if (!rules.length) fail("no_rules", `no active allocation rules for ${dimension}`, 400);
      runId = stableId("alloc-run", `${tenant}/${book}/${dimension}/${from}/${to}/${gl.seq}/${st.version}`);
      const r = allocate(gl, rules, from, to);
      return [{ type: "AllocationRunPrepared", data: { runId, bookId: book, dimension, from, to, ledgerSeq: gl.seq, status: r.status, held: r.held, results: r.results,
        rules: rules.map((x) => ({ ruleId: x.ruleId, sequence: x.sequence, drivers: x.drivers, accounts: x.accounts, source: x.source })) } }];
    });
    return s.runs.get(runId)!;
  }
  async decideRun(tenant: string, book: string, principal: string, runId: string, approved: boolean, note: string) {
    const gl = await this.book(tenant, book);
    const s = await this.run(tenant, book, principal, "budget.approve", (st) => {
      const r = st.runs.get(runId) ?? fail("no_run", `no allocation run ${runId}`, 404);
      if (r.decision) fail("decided", "the run is already decided");
      if (r.by === principal) fail("maker_checker", "maker-checker: the person who prepared a run does not approve it", 403);
      if (approved && r.status === "held") fail("held", `the run is held: ${r.held.join("; ")}`);
      if (approved) {
        const again = allocate(gl, [...st.rules.values()].filter((x) => x.dimension === r.dimension && x.active), r.from, r.to);
        if (JSON.stringify(again.results) !== JSON.stringify(r.results)) fail("stale_run", "the ledger or the rules changed since this run was prepared: prepare it again");
      }
      return [{ type: "AllocationRunDecided", data: { runId, bookId: book, approved, note } }];
    });
    return s.runs.get(runId)!;
  }
  /** The approved run for exactly this dimension and period (latest), if any. */
  approvedRun(s: PlanningState, dimension: string, from: string, to: string) {
    return [...s.runs.values()].filter((r) => r.dimension === dimension && r.from === from && r.to === to && r.decision?.approved).at(-1) ?? null;
  }
  async profitability(tenant: string, book: string, principal: string, dimension: string, from: string, to: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    const [gl, s] = await Promise.all([this.book(tenant, book), this.state(tenant, book)]);
    const run = this.approvedRun(s, dimension, from, to);
    return { dimension, from, to, run: run ? { runId: run.runId, ledgerSeq: run.ledgerSeq, approvedBy: run.decision!.by } : null,
      basis: run ? "Contribution from the ledger; fully allocated margin after the approved allocation run" : "Contribution from the ledger; no approved allocation run for this period, so nothing is allocated",
      ...segmentResults(gl, dimension, from, to, run ? (run.results as RuleResult[]) : null) };
  }
  async allocations(tenant: string, book: string, principal: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    const s = await this.state(tenant, book);
    return { rules: [...s.rules.values()].sort((a, b) => a.dimension.localeCompare(b.dimension) || a.sequence - b.sequence), runs: [...s.runs.values()].reverse() };
  }

  // ---------------------------------------------------------------- covenants and corrective actions (FIN-RPT-03)
  async setCovenant(tenant: string, book: string, principal: string, c: Omit<EventData<"CovenantSet">, "bookId" | "covenantId"> & { covenantId?: string }) {
    const covenantId = c.covenantId ?? stableId("covenant", `${tenant}/${book}/${c.lender}/${c.name}`);
    const s = await this.run(tenant, book, principal, "budget.manage", () => [{ type: "CovenantSet", data: { ...c, covenantId, bookId: book } }]);
    return s.covenants.get(covenantId)!;
  }
  async setAction(tenant: string, book: string, principal: string, a: Omit<EventData<"ManagementActionSet">, "bookId" | "actionId"> & { actionId?: string }) {
    const actionId = a.actionId ?? stableId("mgmt-action", `${tenant}/${book}/${a.title}/${a.owner}/${a.due}`);
    const s = await this.run(tenant, book, principal, "budget.manage", () => [{ type: "ManagementActionSet", data: { ...a, actionId, bookId: book } }]);
    return s.actions.get(actionId)!;
  }

  /** For the management pack: budget by key for a period's months, and the plan state. */
  // ---------------------------------------------------------------- driver-based forecasts (FIN-PLAN-04)
  /**
   * Build a forecast as of a date: freeze the ledger's monthly actuals up to it (journals dated on or before it and
   * already posted), compute each driver for every later month, keep the overlays apart, and create the forecast version
   * (drafted; submitted and approved as any other version). The snapshot, drivers, overlays and hashes are kept.
   */
  async buildForecast(tenant: string, book: string, principal: string, i: { name: string; fiscalYearFrom: string; fiscalYearTo: string; asOf: string; dimension: string | null;
    assumptions: string | null; drivers: Driver[]; overlays: Overlay[]; versionId?: string }) {
    const gl = await this.book(tenant, book);
    if (i.asOf < i.fiscalYearFrom || i.asOf > i.fiscalYearTo) fail("bad_as_of", "the as-of date falls inside the fiscal year", 400);
    if (!i.drivers.length) fail("no_drivers", "a forecast needs at least one driver", 400);
    const asOfMonth = i.asOf.slice(0, 7);
    for (const o of i.overlays) if (o.month <= asOfMonth || `${o.month}-01` > i.fiscalYearTo) fail("bad_overlay", `an overlay is for a month after ${asOfMonth} in the fiscal year (${o.month})`, 400);
    const snapFrom = `${String(Number(i.fiscalYearFrom.slice(0, 4)) - 1)}${i.fiscalYearFrom.slice(4)}`;   // a year before, for seasonal drivers
    const snapshot = snapshotOf(gl, snapFrom, i.asOf, i.dimension), ledgerSeq = gl.seq;
    const lines = forecastLines(snapshot, i.drivers, i.overlays, i.asOf, i.fiscalYearFrom.slice(0, 7), i.fiscalYearTo.slice(0, 7));
    const plan = versionLines(lines);
    for (const l of plan) if (BigInt(l.amount) < 0n) fail("negative", `${l.accountId} ${l.month}: drivers and overlays come to less than zero`, 400);
    const versionId = i.versionId ?? stableId("plan", `${tenant}/${book}/forecast/${i.fiscalYearFrom}/${i.name}`);
    await this.createVersion(tenant, book, principal, { versionId, kind: "forecast", name: i.name, fiscalYearFrom: i.fiscalYearFrom, fiscalYearTo: i.fiscalYearTo, basis: "accrual", cash: false,
      control: "none", dimension: i.dimension, revises: null, asOf: i.asOf, assumptions: i.assumptions });
    await this.setLines(tenant, book, principal, versionId, plan.filter((l) => BigInt(l.amount) > 0n));
    const s = await this.run(tenant, book, principal, "budget.manage", () => [{ type: "ForecastBuilt", data: { versionId, bookId: book, asOf: i.asOf, ledgerSeq, snapshotFrom: snapFrom,
      snapshotHash: hashOf(snapshot), snapshot, drivers: i.drivers, overlays: i.overlays, linesHash: hashOf(lines) } }]);
    return { ...s.versions.get(versionId)!, forecast: this.forecastSummary(s.forecasts.get(versionId)!, lines) };
  }
  private forecastSummary(f: Omit<EventData<"ForecastBuilt">, "bookId"> & { by: string }, lines: ForecastLine[]) {
    const sum = (src: ForecastLine["source"]) => lines.filter((l) => l.source === src).reduce((t, l) => t + BigInt(l.amount), 0n).toString();
    return { versionId: f.versionId, asOf: f.asOf, ledgerSeq: f.ledgerSeq, snapshotHash: f.snapshotHash, linesHash: f.linesHash, drivers: f.drivers, overlays: f.overlays, by: f.by,
      actual: sum("actual"), driver: sum("driver"), overlay: sum("overlay") };
  }
  private linesOf(f: Omit<EventData<"ForecastBuilt">, "bookId">, v: Version) {
    return forecastLines(f.snapshot, f.drivers, f.overlays, f.asOf, v.fiscalYearFrom.slice(0, 7), v.fiscalYearTo.slice(0, 7));
  }
  /**
   * Rebuild a forecast: from its frozen snapshot (it must give the same lines, hash for hash), and from the ledger as it
   * stood at the build (same as-of date and ledger sequence) to show the snapshot is the ledger's. A later posting dated
   * on or before the as-of date is reported, and never enters the forecast.
   */
  async rebuildForecast(tenant: string, book: string, principal: string, versionId: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    const [gl, s] = await Promise.all([this.book(tenant, book), this.state(tenant, book)]);
    const f = s.forecasts.get(versionId) ?? fail("no_forecast", `no built forecast ${versionId}`, 404), v = s.versions.get(versionId)!;
    const lines = this.linesOf(f, v), fromLedger = snapshotOf(gl, f.snapshotFrom, f.asOf, v.dimension, f.ledgerSeq), now = snapshotOf(gl, f.snapshotFrom, f.asOf, v.dimension);
    const stored = new Map(v.lines.map((l) => [`${keyOf(l)}|${l.month}`, l.amount]));
    const again = versionLines(lines).filter((l) => BigInt(l.amount) > 0n);
    return { versionId, asOf: f.asOf, ledgerSeq: f.ledgerSeq, reproduced: hashOf(lines) === f.linesHash && again.length === stored.size && again.every((l) => stored.get(`${keyOf(l)}|${l.month}`) === l.amount),
      snapshotMatchesLedger: hashOf(fromLedger) === f.snapshotHash, laterPostingsDatedBefore: hashOf(now) !== f.snapshotHash,
      changedSince: now.filter((r) => !f.snapshot.some((x) => x.accountId === r.accountId && x.segment === r.segment && x.month === r.month && x.amount === r.amount)).map((r) => ({ ...r })) };
  }
  async setExclusion(tenant: string, book: string, principal: string, x: { accountId: string; month: string | null; reason: string; active: boolean; exclusionId?: string }) {
    const exclusionId = x.exclusionId ?? stableId("fc-exclusion", `${tenant}/${book}/${x.accountId}/${x.month ?? "all"}`);
    const s = await this.run(tenant, book, principal, "budget.manage", () => [{ type: "ForecastExclusionSet", data: { exclusionId, bookId: book, accountId: x.accountId, month: x.month, reason: x.reason, active: x.active } }]);
    return s.exclusions.get(exclusionId)!;
  }
  /** Accuracy of every built forecast (or those named) at `evaluateAsOf`, reading actuals as at that date only. */
  async forecastAccuracy(tenant: string, book: string, principal: string, evaluateAsOf: string, versionIds?: string[]) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    const [gl, s] = await Promise.all([this.book(tenant, book), this.state(tenant, book)]);
    const built = [...s.forecasts.values()].filter((f) => (!versionIds?.length || versionIds.includes(f.versionId)) && f.asOf < evaluateAsOf).map((f) => {
      const v = s.versions.get(f.versionId)!;
      return { versionId: f.versionId, name: v.name, asOf: f.asOf, ledgerSeq: f.ledgerSeq, lines: this.linesOf(f, v), dimension: v.dimension };
    });
    const exclusions: Exclusion[] = [...s.exclusions.values()].filter((e) => e.active).map((e) => ({ exclusionId: e.exclusionId, accountId: e.accountId, month: e.month, reason: e.reason }));
    // Actuals as at the evaluation date: nothing dated after it is read.
    const actual = (k: Key, m: string, f: { dimension?: string | null }) => {
      let t = 0n;
      for (const w of ledgerLines(gl, `${m}-01`, monthEnd(m) < evaluateAsOf ? monthEnd(m) : evaluateAsOf, f.dimension ?? null)) if (w.accountId === k.accountId && (k.segment === null || w.segment === k.segment)) t += w.amount;
      return t;
    };
    return { ...accuracy(built, actual, evaluateAsOf, exclusions), exclusions, forecasts: built.map((b) => ({ versionId: b.versionId, name: b.name, asOf: b.asOf, ledgerSeq: b.ledgerSeq })) };
  }

  // ---------------------------------------------------------------- variance bridges (FIN-COST-02)
  async setBridgeModel(tenant: string, book: string, principal: string, m: { modelId?: string; name: string; lines: ModelLine[] }) {
    const gl = await this.book(tenant, book), modelId = m.modelId ?? stableId("bridge-model", `${tenant}/${book}/${m.name}`);
    const seen = new Set<string>();
    for (const l of m.lines) {
      if (seen.has(l.lineId)) fail("duplicate_line", `line ${l.lineId} appears twice`, 400);
      seen.add(l.lineId);
      for (const a of l.accounts) {
        const acc = gl.accounts.get(a);
        if (!acc) fail("bad_account", `no account ${a}`, 400);
        if ((l.kind === "revenue") !== (acc!.nature === "income") || !["income", "expense"].includes(acc!.nature)) fail("bad_account", `${a} is ${acc!.nature}; a ${l.kind} line takes ${l.kind === "revenue" ? "income" : "expense"} accounts`, 400);
      }
    }
    const s = await this.run(tenant, book, principal, "budget.manage", () => [{ type: "BridgeModelSet", data: { modelId, bookId: book, name: m.name, lines: m.lines } }]);
    return s.models.get(modelId)!;
  }
  async decideBridgeModel(tenant: string, book: string, principal: string, modelId: string, approved: boolean, note: string) {
    const s = await this.run(tenant, book, principal, "budget.approve", (st) => {
      const m = st.models.get(modelId) ?? fail("no_model", `no bridge model ${modelId}`, 404);
      if (m.status !== "draft") fail("decided", `${m.name} is already ${m.status}`);
      if (m.preparedBy === principal) fail("maker_checker", "maker-checker: the person who set up a bridge model does not approve it", 403);
      return [{ type: "BridgeModelDecided", data: { modelId, bookId: book, approved, note } }];
    });
    return s.models.get(modelId)!;
  }
  /** Run an approved model on a budget version for [from, to] with the quantities given; the result and the ledger position are kept. */
  async runBridge(tenant: string, book: string, principal: string, r: { modelId: string; versionId: string; from: string; to: string; quantities: Quantities[] }) {
    const gl = await this.book(tenant, book);
    const runId = stableId("bridge-run", `${tenant}/${book}/${r.modelId}/${r.versionId}/${r.from}/${r.to}/${gl.seq}/${hashOf(r.quantities)}`);
    const s = await this.run(tenant, book, principal, "budget.manage", (st) => {
      const m = st.models.get(r.modelId) ?? fail("no_model", `no bridge model ${r.modelId}`, 404);
      if (m.status !== "approved") fail("not_approved", `${m.name} is ${m.status}: a bridge runs only on approved formulas and mapping`);
      const v = st.versions.get(r.versionId) ?? fail("no_version", `no version ${r.versionId}`, 404);
      if (v.status !== "approved") fail("not_approved", `${v.name} is ${v.status}: compare with an approved version`);
      if (r.from > r.to) fail("bad_period", "from is after to", 400);
      for (const q of r.quantities) if (!m.lines.some((l) => l.lineId === q.lineId)) fail("bad_line", `no line ${q.lineId} in ${m.name}`, 400);
      return [{ type: "BridgeRunPrepared", data: { runId, bookId: book, modelId: m.modelId, versionId: v.versionId, from: r.from, to: r.to, ledgerSeq: gl.seq, quantities: r.quantities,
        result: this.computeBridge(gl, st, m, v, r.from, r.to, r.quantities) } }];
    });
    return this.bridgeView(s, s.bridgeRuns.get(runId)!);
  }
  private computeBridge(gl: BookState, st: PlanningState, m: BridgeModel, v: Version, from: string, to: string, quantities: Quantities[]) {
    const months = new Set<string>(); for (let k = from.slice(0, 7); k <= to.slice(0, 7); ) { months.add(k); const [y, mm] = k.split("-").map(Number) as [number, number]; k = mm === 12 ? `${y + 1}-01` : `${y}-${String(mm + 1).padStart(2, "0")}`; }
    const budgetLines = v.lines.filter((l) => months.has(l.month));
    const budgetOf = (acc: string, seg: string | null) => budgetLines.filter((l) => l.accountId === acc && (seg === null || l.segment === seg)).reduce((t, l) => t + BigInt(l.amount), 0n);
    const amounts = new Map<string, { budget: bigint; actual: bigint }>();
    for (const l of m.lines) amounts.set(l.lineId, { budget: l.accounts.reduce((t, a) => t + budgetOf(a, l.segment), 0n), actual: l.accounts.reduce((t, a) => t + actualOf(gl, { accountId: a, segment: l.segment }, from, to, v.dimension), 0n) });
    const lines = bridge(m.lines, amounts, quantities);
    // Unmapped: every income or expense account's budget and actual not covered by a line.
    const accounts = new Set<string>([...budgetLines.map((l) => l.accountId)]);
    for (const w of ledgerLines(gl, from, to, v.dimension)) accounts.add(w.accountId);
    const unmapped: { accountId: string; name: string; nature: "income" | "expense"; budget: string; actual: string }[] = [];
    for (const a of [...accounts].sort()) {
      const acc = gl.accounts.get(a);
      if (!acc || (acc.nature !== "income" && acc.nature !== "expense")) continue;
      const cov = m.lines.filter((l) => l.accounts.includes(a));
      if (cov.some((l) => l.segment === null)) continue;
      const b = budgetOf(a, null) - cov.reduce((t, l) => t + budgetOf(a, l.segment), 0n);
      const x = actualOf(gl, { accountId: a, segment: null }, from, to, v.dimension) - cov.reduce((t, l) => t + actualOf(gl, { accountId: a, segment: l.segment }, from, to, v.dimension), 0n);
      if (b !== 0n || x !== 0n) unmapped.push({ accountId: a, name: acc.name, nature: acc.nature, budget: b.toString(), actual: x.toString() });
    }
    return { lines, unmapped, totals: totals(lines, unmapped) };
  }
  async explainBridge(tenant: string, book: string, principal: string, e: { runId: string; component: Component | "unmapped"; lineId: string | null; text: string; evidence: string | null }) {
    const explanationId = stableId("bridge-explanation", `${tenant}/${book}/${e.runId}/${e.component}/${e.lineId ?? ""}/${e.text}`);
    const s = await this.run(tenant, book, principal, "budget.manage", (st) => {
      const r = st.bridgeRuns.get(e.runId) ?? fail("no_run", `no bridge run ${e.runId}`, 404);
      if (e.lineId && !(r.result as { lines: BridgeLine[] }).lines.some((l) => l.lineId === e.lineId)) fail("bad_line", `no line ${e.lineId} in the run`, 400);
      return [{ type: "BridgeExplained", data: { explanationId, bookId: book, ...e } }];
    });
    return this.bridgeView(s, s.bridgeRuns.get(e.runId)!);
  }
  private bridgeView(s: PlanningState, r: EventData<"BridgeRunPrepared"> & { by: string }) {
    const res = r.result as { lines: BridgeLine[]; unmapped: { accountId: string; name: string; nature: "income" | "expense"; budget: string; actual: string }[]; totals: ReturnType<typeof totals> };
    const ex: Explanation[] = s.explanations.filter((e) => e.runId === r.runId).map((e) => ({ explanationId: e.explanationId, component: e.component, lineId: e.lineId, text: e.text, evidence: e.evidence, by: e.by }));
    return { runId: r.runId, modelId: r.modelId, model: s.models.get(r.modelId)?.name ?? r.modelId, versionId: r.versionId, version: s.versions.get(r.versionId)?.name ?? r.versionId, from: r.from, to: r.to,
      ledgerSeq: r.ledgerSeq, by: r.by, quantities: r.quantities, ...res, explanations: ex, narrative: narrative(res.lines, res.totals, ex, (v) => rs(v)) };
  }
  async bridges(tenant: string, book: string, principal: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    const s = await this.state(tenant, book);
    return { models: [...s.models.values()], runs: [...s.bridgeRuns.values()].reverse().slice(0, 20).map((r) => this.bridgeView(s, r)),
      versions: [...s.versions.values()].filter((v) => v.status === "approved").map(summary),
      forecasts: [...s.forecasts.values()].map((f) => this.forecastSummary(f, this.linesOf(f, s.versions.get(f.versionId)!))).map((f) => ({ ...f, name: s.versions.get(f.versionId)?.name ?? f.versionId, status: s.versions.get(f.versionId)?.status })),
      exclusions: [...s.exclusions.values()] };
  }

  async forPack(tenant: string, book: string, from: string, to: string) {
    const s = await this.state(tenant, book);
    const budget = this.current(s, "budget", to) ?? this.current(s, "budget", from);
    const forecast = this.current(s, "forecast", to);
    const months = new Set(monthsIn(from, to));
    return { s, budget, forecast, budgetInPeriod: budget ? this.budgetByKey(s, budget, months) : null, forecastInPeriod: forecast ? this.budgetByKey(s, forecast, months) : null,
      scenarios: [...s.versions.values()].filter((v) => v.kind === "scenario" && v.fiscalYearFrom <= to && from <= v.fiscalYearTo).map((v) => ({ ...summary(v), byKey: this.budgetByKey(s, v, months) })) };
  }
}

/** Each month (YYYY-MM) from one date to another, inclusive. */
export function monthsOf(from: string, to: string): string[] {
  const out: string[] = [];
  let y = Number(from.slice(0, 4)), m = Number(from.slice(5, 7));
  const end = to.slice(0, 7);
  for (let i = 0; i < 60; i++) {
    const k = `${y}-${String(m).padStart(2, "0")}`;
    if (k > end) break;
    out.push(k);
    if (++m > 12) { m = 1; y++; }
  }
  return out;
}
/** The same day some years away (29 February becomes 28 February). */
export function addYears(iso: string, n: number): string {
  const y = Number(iso.slice(0, 4)) + n, md = iso.slice(5, 10);
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  return `${y}-${md === "02-29" && !leap ? "02-28" : md}`;
}
const splitKey = (k: string): [string, string | null] => { const i = k.indexOf("|"); return [k.slice(0, i), k.slice(i + 1) || null]; };
const order = (n: string) => (n === "income" ? 0 : n === "expense" ? 1 : 2);
const summary = (v: Version) => ({ versionId: v.versionId, kind: v.kind, name: v.name, fiscalYearFrom: v.fiscalYearFrom, fiscalYearTo: v.fiscalYearTo, basis: v.basis, cash: v.cash,
  control: v.control, dimension: v.dimension, revises: v.revises, asOf: v.asOf, assumptions: v.assumptions, status: v.status, preparedBy: v.preparedBy, decidedBy: v.decidedBy,
  note: v.note, total: v.lines.reduce((t, l) => t + BigInt(l.amount), 0n).toString() });
