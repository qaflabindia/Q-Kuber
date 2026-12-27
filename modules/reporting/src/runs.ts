/**
 * Report runs (FIN-RPT-04 manifest, FIN-RPT-10 correction and reissue, FIN-RPT-17 review view).
 *
 * A report run freezes one set of mapped financial statements (the FIN-RPT-01 engine) with a manifest of everything that
 * produced it: the reporting context (purpose, framework and basis, period and comparative, presentation currency, entity)
 * and the pinned sources (the ledger position and its chain hash, the statement mapping's id, version and content hash,
 * the engine version). The figures carry an output hash. Replaying the run recomputes the statements from the journals
 * 1..pinned position under the same mapping and compares the hash, so an issued pack can always be reproduced.
 *
 * Lifecycle, with maker-checker at each step:
 *   draft     prepared by a preparer (plan.prepare) from a caught-up ledger
 *   reviewed  a reviewer other than the preparer (plan.approve) has looked at the checks and gaps; a failed balance check,
 *             or a run that went stale, cannot be reviewed; gaps (unmapped accounts, unavailable statements) need a note
 *   issued    an issuer other than the preparer (plan.approve.period) releases it; issuing replays it first and refuses
 *             when the replay does not reproduce the output hash or when the run went stale
 *   superseded  replaced by a reissue; kept, readable and marked, never edited
 *   discarded   a draft or reviewed run withdrawn by its preparer or reviewer before issue
 *
 * Standing (FIN-RPT-10): a run goes stale when journals are posted after its position dated within its periods, or when
 * the statement mapping its framework uses has changed. impact() lists the changed cells with their deltas and the
 * journals behind them. A reissue is a new version that supersedes the issued run once it is itself issued, with a
 * bridge (the changed cells, the unchanged count, the journals, a mapping change) and the reason; it goes through
 * review and issue again. A reissue keeps the original's context: a different framework, period or currency is a new
 * report, not a correction, and two runs of different contexts are never compared or bridged (mixed-context rejection).
 */
import type { TransactionSql } from "postgres";
import { canonical, sha256, uuid, type EventData, type FinancialStatementKey } from "@kuber/contracts";
import type { EventStore, Migration } from "@kuber/eventstore";
import { FinReportError, mappingHash, type FinReports, type StatementBundle, type StatementParams, type ExportFile } from "./fin/index.ts";

/** Bumped whenever the statements engine changes what it computes for the same journals and mapping. */
export const STATEMENT_ENGINE = "kuber-fin-statements/1";
export const RUN_PURPOSES = ["management", "board", "lender", "statutory", "audit", "tax"] as const;
export type RunPurpose = typeof RUN_PURPOSES[number];
export type RunStatus = "draft" | "reviewed" | "issued" | "superseded" | "discarded";

export const REPORT_RUN_MIGRATION: Migration = {
  id: "reporting-008-report-runs",
  // FIN-RPT-04/10/17: frozen report runs. The body (the statements) is sealed under the tenant key; the manifest columns
  // are plain so runs can be listed and checked without opening it. Rows are updated only by status transitions.
  sql: `
CREATE TABLE reporting.report_runs (
  tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, book_id TEXT NOT NULL, series_id TEXT NOT NULL, version INT NOT NULL,
  supersedes TEXT, superseded_by TEXT, purpose TEXT NOT NULL, title TEXT NOT NULL,
  framework TEXT NOT NULL, basis TEXT NOT NULL, entity TEXT, currency TEXT NOT NULL,
  period_from DATE NOT NULL, period_to DATE NOT NULL, compare_from DATE, compare_to DATE,
  ledger_seq INT NOT NULL, ledger_hash TEXT, mapping_id TEXT, mapping_version INT, mapping_hash TEXT, engine TEXT NOT NULL,
  output_hash TEXT NOT NULL, body TEXT NOT NULL, checks_failed INT NOT NULL, gaps INT NOT NULL,
  status TEXT NOT NULL, reason TEXT, bridge JSONB,
  prepared_by TEXT NOT NULL, prepared_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_by TEXT, reviewed_at TIMESTAMPTZ, review_note TEXT,
  issued_by TEXT, issued_at TIMESTAMPTZ, discarded_by TEXT, discarded_at TIMESTAMPTZ, discard_note TEXT,
  PRIMARY KEY (tenant_id, run_id), UNIQUE (tenant_id, series_id, version));
CREATE INDEX report_runs_book ON reporting.report_runs (tenant_id, book_id, prepared_at DESC);
ALTER TABLE reporting.report_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE reporting.report_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reporting.report_runs
  USING (tenant_id = current_setting('kuber.tenant', true)) WITH CHECK (tenant_id = current_setting('kuber.tenant', true));
CREATE POLICY system_scope ON reporting.report_runs TO kuber_system_scope USING (true) WITH CHECK (true);
`,
};

interface RunRow {
  run_id: string; book_id: string; series_id: string; version: number; supersedes: string | null; superseded_by: string | null;
  purpose: string; title: string; framework: string; basis: string; entity: string | null; currency: string;
  period_from: string; period_to: string; compare_from: string | null; compare_to: string | null;
  ledger_seq: number; ledger_hash: string | null; mapping_id: string | null; mapping_version: number | null; mapping_hash: string | null; engine: string;
  output_hash: string; body: string; checks_failed: number; gaps: number; status: RunStatus; reason: string | null; bridge: Bridge | null;
  prepared_by: string; prepared_at: Date; reviewed_by: string | null; reviewed_at: Date | null; review_note: string | null;
  issued_by: string | null; issued_at: Date | null; discarded_by: string | null; discarded_at: Date | null; discard_note: string | null;
}

export interface RunManifest {
  runId: string; bookId: string; seriesId: string; version: number; supersedes: string | null; supersededBy: string | null;
  title: string; status: RunStatus;
  context: { purpose: string; framework: string; basis: string; entity: string | null; currency: string;
    period: { from: string; to: string }; comparative: { from: string; to: string } | null };
  sources: { ledgerSeq: number; ledgerHash: string | null; mapping: { id: string; version: number; hash: string } | null; engine: string };
  outputHash: string; checksFailed: number; gaps: number; reason: string | null;
  preparedBy: string; preparedAt: string; reviewedBy: string | null; reviewedAt: string | null; reviewNote: string | null;
  issuedBy: string | null; issuedAt: string | null; discardedBy: string | null; discardedAt: string | null; discardNote: string | null;
}
export interface ChangedCell { statement: string; row: string; label: string; column: "current" | "comparative"; before: string | null; after: string | null; delta: string | null }
export interface ImpactJournal { journalId: string; seq: number; date: string; narration: string; voucherType: string; lines: { accountId: string; amount: string }[] }
export interface Bridge {
  fromRunId: string; fromVersion: number; ledgerSeqFrom: number; ledgerSeqTo: number;
  changed: ChangedCell[]; unchanged: number; journals: ImpactJournal[]; journalsMore: number;
  mappingChange: { from: string | null; to: string | null } | null;
}
export interface Standing { state: "current" | "stale"; laterJournals: number; mappingChanged: boolean; frameworkChanged: boolean; reasons: string[] }

const iso = (d: Date | string | null) => d === null ? null : typeof d === "string" ? d.slice(0, 10) : d.toISOString().slice(0, 10);
const ts = (d: Date | null) => d ? d.toISOString() : null;
export const reportRunCtx = (runId: string) => `reporting.report_runs.body|${runId}`;

/**
 * The figures a run states: every statement's rows (key, label, kind, amounts) and checks, the mapping, periods and
 * currency. Column status and its reasons (certification, provisional journals) are metadata that can change after the
 * run without changing a figure, so they are kept in the body but left out of the hash.
 */
export function figuresOf(b: StatementBundle) {
  const statements = Object.fromEntries(Object.entries(b.statements).map(([k, s]) => [k, {
    kind: s.kind, rows: s.rows.map((r) => ({ key: r.key, label: r.label, kind: r.kind, amounts: r.amounts })),
    checks: s.checks.map((c) => ({ label: c.label, ok: c.ok, column: c.column })),
  }]));
  return { mapping: b.mapping ? { id: b.mapping.id, version: b.mapping.version } : null, periods: b.periods, currency: b.currency,
    translation: b.translation?.closingRates ?? null, statements };
}
export const outputHashOf = (b: StatementBundle) => sha256(canonical(figuresOf(b)));

/** Every failed balance or reconciliation check of the bundle. */
export function failedChecks(b: StatementBundle) {
  return Object.values(b.statements).flatMap((s) => s.checks.filter((c) => !c.ok).map((c) => ({ statement: s.title, label: c.label, column: c.column, detail: c.detail ?? null })));
}
/** Gaps shown explicitly, never filled: exception rows (unmapped accounts, missing data) and statements that are unavailable. */
export function gapsOf(b: StatementBundle) {
  const out: { statement: string; kind: "exception" | "unavailable"; text: string }[] = [];
  for (const s of Object.values(b.statements)) {
    if (s.status === "unavailable") out.push({ statement: s.title, kind: "unavailable", text: s.reasons.join("; ") || "not available for this book" });
    for (const e of s.exceptions) out.push({ statement: s.title, kind: "exception", text: e });
  }
  return out;
}

/** Cell-by-cell difference of two bundles' figures (rows matched by statement and row key). */
export function diffFigures(before: StatementBundle, after: StatementBundle): { changed: ChangedCell[]; unchanged: number } {
  const changed: ChangedCell[] = [];
  let unchanged = 0;
  const keys = new Set([...Object.keys(before.statements), ...Object.keys(after.statements)]) as Set<FinancialStatementKey>;
  for (const k of keys) {
    const a = before.statements[k], b = after.statements[k];
    const rowsA = new Map((a?.rows ?? []).filter((r) => r.kind !== "note").map((r) => [r.key, r]));
    const rowsB = new Map((b?.rows ?? []).filter((r) => r.kind !== "note").map((r) => [r.key, r]));
    for (const key of new Set([...rowsA.keys(), ...rowsB.keys()])) {
      const ra = rowsA.get(key), rb = rowsB.get(key);
      for (const [i, column] of (["current", "comparative"] as const).entries()) {
        const x = ra?.amounts[i] ?? null, y = rb?.amounts[i] ?? null;
        if (ra && rb && i >= ra.amounts.length && i >= rb.amounts.length) continue;
        // A row that appears or disappears with a zero amount is not a change in figures.
        if ((x ?? "0") === (y ?? "0")) { unchanged++; continue; }
        const delta = x !== null && y !== null && /^-?\d+$/.test(x) && /^-?\d+$/.test(y) ? String(BigInt(y) - BigInt(x)) : null;
        changed.push({ statement: (b ?? a)!.title, row: key, label: (rb ?? ra)!.label, column, before: x, after: y, delta });
      }
    }
  }
  return { changed, unchanged };
}

/** The reporting context two runs must share to be compared or bridged. */
function contextKey(r: Pick<RunManifest, "bookId" | "context">) {
  const c = r.context;
  return { book: r.bookId, framework: c.framework, basis: c.basis, currency: c.currency, period: `${c.period.from}..${c.period.to}`,
    comparative: c.comparative ? `${c.comparative.from}..${c.comparative.to}` : "none" };
}
export function assertSameContext(a: Pick<RunManifest, "bookId" | "context" | "runId">, b: Pick<RunManifest, "bookId" | "context" | "runId">) {
  const x = contextKey(a), y = contextKey(b);
  const diff = (Object.keys(x) as (keyof typeof x)[]).filter((k) => x[k] !== y[k]);
  if (diff.length) throw new FinReportError("mixed_context",
    `runs ${a.runId} and ${b.runId} were prepared in different reporting contexts (${diff.map((k) => `${k}: ${x[k]} vs ${y[k]}`).join("; ")}); figures from different contexts are never compared or combined`, 409);
}

export interface PrepareInput { purpose: RunPurpose; title?: string; params: StatementParams }

export class ReportRuns {
  constructor(private store: EventStore, private fin: FinReports) {}

  private tx<T>(t: string, fn: (tx: TransactionSql) => Promise<T>) { return this.store.tenantTx(t, fn); }
  private manifest(r: RunRow): RunManifest {
    return {
      runId: r.run_id, bookId: r.book_id, seriesId: r.series_id, version: r.version, supersedes: r.supersedes, supersededBy: r.superseded_by,
      title: r.title, status: r.status,
      context: { purpose: r.purpose, framework: r.framework, basis: r.basis, entity: r.entity, currency: r.currency,
        period: { from: iso(r.period_from)!, to: iso(r.period_to)! }, comparative: r.compare_from ? { from: iso(r.compare_from)!, to: iso(r.compare_to)! } : null },
      sources: { ledgerSeq: r.ledger_seq, ledgerHash: r.ledger_hash, mapping: r.mapping_id ? { id: r.mapping_id, version: r.mapping_version!, hash: r.mapping_hash! } : null, engine: r.engine },
      outputHash: r.output_hash, checksFailed: r.checks_failed, gaps: r.gaps, reason: r.reason,
      preparedBy: r.prepared_by, preparedAt: r.prepared_at.toISOString(), reviewedBy: r.reviewed_by, reviewedAt: ts(r.reviewed_at), reviewNote: r.review_note,
      issuedBy: r.issued_by, issuedAt: ts(r.issued_at), discardedBy: r.discarded_by, discardedAt: ts(r.discarded_at), discardNote: r.discard_note,
    };
  }
  private async row(tx: TransactionSql, t: string, runId: string, lock = false): Promise<RunRow> {
    const [r] = lock
      ? await tx<RunRow[]>`SELECT * FROM reporting.report_runs WHERE tenant_id = ${t} AND run_id = ${runId} FOR UPDATE`
      : await tx<RunRow[]>`SELECT * FROM reporting.report_runs WHERE tenant_id = ${t} AND run_id = ${runId}`;
    if (!r) throw new FinReportError("no_run", `no report run ${runId}`, 404);
    return r;
  }
  private paramsOf(m: RunManifest): StatementParams {
    const c = m.context;
    return { from: c.period.from, to: c.period.to, comparative: !!c.comparative, compareFrom: c.comparative?.from ?? null, compareTo: c.comparative?.to ?? null, currency: c.currency };
  }
  private async open(t: string, r: RunRow): Promise<StatementBundle> {
    return JSON.parse((await this.store.keys(t)).openText(r.body, reportRunCtx(r.run_id))) as StatementBundle;
  }

  /** The ledger chain hash of journal `seq` (null for an empty book). */
  private async ledgerHashAt(t: string, bookId: string, seq: number): Promise<string | null> {
    if (seq === 0) return null;
    const e = (await this.store.readStream(t, `${t}/book/${bookId}`)).find((x) => x.type === "JournalPosted" && (x.data as EventData<"JournalPosted">).seq === seq);
    return (e?.data as EventData<"JournalPosted"> | undefined)?.hash ?? null;
  }

  /** The mapping the book's framework uses now, with its content hash. */
  private async currentMapping(t: string, bookId: string) {
    const book = await this.fin.bookOf(t, bookId);
    const m = this.fin.mappingFor(book.framework);
    return { book, mapping: m ? { id: m.id, version: m.version, hash: mappingHash(m) } : null };
  }

  /** Compute the statements at the current, caught-up ledger position, with everything a manifest pins. */
  private async compute(t: string, bookId: string, params: StatementParams) {
    const { book, mapping } = await this.currentMapping(t, bookId);
    const bundle = await this.fin.statements(t, bookId, params, { freshness: "wait", timeoutMs: 10_000 });
    const basis = bundle.basis as { projectedSeq: number; projectedHash: string | null };
    return { book, mapping, bundle, seq: basis.projectedSeq, hash: basis.projectedHash };
  }

  private async insert(t: string, bookId: string, x: { seriesId: string; version: number; supersedes: string | null; purpose: string; title: string;
    reason: string | null; bridge: Bridge | null; by: string; computed: Awaited<ReturnType<ReportRuns["compute"]>> }): Promise<RunManifest> {
    const runId = uuid(), { book, mapping, bundle, seq, hash } = x.computed;
    const { basis: _basis, ...frozen } = bundle;
    const body = (await this.store.keys(t)).seal(JSON.stringify(frozen), reportRunCtx(runId));
    const p = bundle.periods;
    const row = await this.tx(t, async (tx) => (await tx<RunRow[]>`
      INSERT INTO reporting.report_runs (tenant_id, run_id, book_id, series_id, version, supersedes, purpose, title, framework, basis, entity, currency,
        period_from, period_to, compare_from, compare_to, ledger_seq, ledger_hash, mapping_id, mapping_version, mapping_hash, engine,
        output_hash, body, checks_failed, gaps, status, reason, bridge, prepared_by)
      VALUES (${t}, ${runId}, ${bookId}, ${x.seriesId}, ${x.version}, ${x.supersedes}, ${x.purpose}, ${x.title}, ${book.framework}, ${book.basis},
        ${book.legalEntityId ?? null}, ${bundle.currency}, ${p[0]!.from}, ${p[0]!.to}, ${p[1]?.from ?? null}, ${p[1]?.to ?? null}, ${seq}, ${hash},
        ${mapping?.id ?? null}, ${mapping?.version ?? null}, ${mapping?.hash ?? null}, ${STATEMENT_ENGINE}, ${outputHashOf(bundle)}, ${body},
        ${failedChecks(bundle).length}, ${gapsOf(bundle).length}, 'draft', ${x.reason}, ${x.bridge ? tx.json(x.bridge as never) : null}, ${x.by})
      RETURNING *`)[0]!);
    return this.manifest(row);
  }

  /** FIN-RPT-04: prepare a run (a draft) from the caught-up ledger. */
  async prepare(t: string, bookId: string, i: PrepareInput, by: string): Promise<RunManifest> {
    if (!RUN_PURPOSES.includes(i.purpose)) throw new FinReportError("bad_purpose", `purpose must be one of ${RUN_PURPOSES.join(", ")}`);
    const computed = await this.compute(t, bookId, i.params);
    const p = computed.bundle.periods[0]!;
    const title = (i.title?.trim() || `Financial statements ${p.from} to ${p.to}`).slice(0, 200);
    return this.insert(t, bookId, { seriesId: uuid(), version: 1, supersedes: null, purpose: i.purpose, title, reason: null, bridge: null, by, computed });
  }

  async list(t: string, bookId: string): Promise<RunManifest[]> {
    return (await this.tx(t, (tx) => tx<RunRow[]>`SELECT * FROM reporting.report_runs WHERE tenant_id = ${t} AND book_id = ${bookId} ORDER BY prepared_at DESC, version DESC`))
      .map((r) => this.manifest(r));
  }

  /** A run's manifest and its frozen statements, with its checks and gaps. */
  async get(t: string, runId: string): Promise<RunManifest & { bundle: StatementBundle; checks: ReturnType<typeof failedChecks>; gapList: ReturnType<typeof gapsOf>; bridge: Bridge | null }> {
    const r = await this.tx(t, (tx) => this.row(tx, t, runId));
    const bundle = await this.open(t, r);
    return { ...this.manifest(r), bundle, checks: failedChecks(bundle), gapList: gapsOf(bundle), bridge: r.bridge };
  }
  async bookOfRun(t: string, runId: string): Promise<string> { return (await this.tx(t, (tx) => this.row(tx, t, runId))).book_id; }

  /** FIN-RPT-04: recompute the run at its pinned position and mapping, and compare the output hash and the ledger hash. */
  async replay(t: string, runId: string) {
    const r = await this.tx(t, (tx) => this.row(tx, t, runId));
    const m = this.manifest(r);
    const { mapping } = await this.currentMapping(t, r.book_id);
    const mappingMatches = (mapping?.hash ?? null) === r.mapping_hash;
    const ledgerHash = await this.ledgerHashAt(t, r.book_id, r.ledger_seq);
    const ledgerMatches = ledgerHash === r.ledger_hash;
    let outputHash: string | null = null, problem: string | null = null;
    if (!mappingMatches) problem = `the run was prepared under mapping ${r.mapping_id} v${r.mapping_version}; the book's framework now uses ${mapping ? `${mapping.id} v${mapping.version}` : "no mapping"}, so it cannot be replayed as it was`;
    else {
      const b = await this.fin.statements(t, r.book_id, this.paramsOf(m), { freshness: "require", atSeq: r.ledger_seq });
      outputHash = outputHashOf(b);
    }
    const matches = mappingMatches && ledgerMatches && outputHash === r.output_hash && r.engine === STATEMENT_ENGINE;
    return { runId, ledgerSeq: r.ledger_seq, ledgerMatches, mappingMatches, engineMatches: r.engine === STATEMENT_ENGINE,
      expected: r.output_hash, reproduced: outputHash, matches, problem };
  }

  /** FIN-RPT-10: is the run still a true statement of its periods? */
  async standing(t: string, runId: string): Promise<Standing> {
    const r = await this.tx(t, (tx) => this.row(tx, t, runId));
    return this.standingOf(t, r);
  }
  private async standingOf(t: string, r: RunRow): Promise<Standing> {
    const to = iso(r.period_to)!;
    const [later] = await this.tx(t, (tx) => tx<{ n: number }[]>`
      SELECT count(DISTINCT journal_id)::int AS n FROM reporting.lines WHERE tenant_id = ${t} AND book_id = ${r.book_id} AND seq > ${r.ledger_seq} AND txn_date <= ${to}::date`);
    const { book, mapping } = await this.currentMapping(t, r.book_id);
    const frameworkChanged = book.framework !== r.framework;
    const mappingChanged = (mapping?.hash ?? null) !== r.mapping_hash;
    const reasons: string[] = [];
    if (later!.n) reasons.push(`${later!.n} journal(s) were posted after this run, dated on or before ${to}`);
    if (frameworkChanged) reasons.push(`the book's framework changed from ${r.framework} to ${book.framework}: prepare a new run`);
    else if (mappingChanged) reasons.push(`the statement mapping changed from ${r.mapping_id ?? "none"} v${r.mapping_version ?? "-"} to ${mapping ? `${mapping.id} v${mapping.version}` : "none"}`);
    return { state: reasons.length ? "stale" : "current", laterJournals: later!.n, mappingChanged, frameworkChanged, reasons };
  }

  /** The journals posted after `seq` dated on or before `to`, oldest first, with their lines (net per account). */
  private async laterJournals(t: string, bookId: string, seq: number, to: string, limit = 100): Promise<{ journals: ImpactJournal[]; more: number }> {
    const rows = await this.tx(t, (tx) => tx<{ journal_id: string; seq: number; d: string; narration: string; voucher_type: string; account_id: string; net: string }[]>`
      SELECT journal_id, min(seq) AS seq, min(txn_date)::text AS d, min(narration) AS narration, min(voucher_type) AS voucher_type, account_id, SUM(amount)::text AS net
      FROM reporting.lines WHERE tenant_id = ${t} AND book_id = ${bookId} AND seq > ${seq} AND txn_date <= ${to}::date
      GROUP BY journal_id, account_id ORDER BY min(seq), account_id`);
    const by = new Map<string, ImpactJournal>();
    for (const r of rows) {
      const j = by.get(r.journal_id) ?? { journalId: r.journal_id, seq: r.seq, date: r.d, narration: r.narration, voucherType: r.voucher_type, lines: [] };
      j.lines.push({ accountId: r.account_id, amount: r.net });
      by.set(r.journal_id, j);
    }
    const all = [...by.values()];
    return { journals: all.slice(0, limit), more: Math.max(0, all.length - limit) };
  }

  /** FIN-RPT-10: what would change if the run were prepared again now: the changed cells, their deltas and the journals behind them. */
  async impact(t: string, runId: string): Promise<Bridge & { standing: Standing }> {
    const r = await this.tx(t, (tx) => this.row(tx, t, runId));
    const m = this.manifest(r);
    const computed = await this.compute(t, r.book_id, this.paramsOf(m));
    return { ...await this.bridgeOf(t, r, computed), standing: await this.standingOf(t, r) };
  }
  private async bridgeOf(t: string, r: RunRow, c: Awaited<ReturnType<ReportRuns["compute"]>>): Promise<Bridge> {
    const before = await this.open(t, r);
    const { changed, unchanged } = diffFigures(before, c.bundle);
    const { journals, more } = await this.laterJournals(t, r.book_id, r.ledger_seq, iso(r.period_to)!);
    const was = r.mapping_id ? `${r.mapping_id} v${r.mapping_version}` : null, now = c.mapping ? `${c.mapping.id} v${c.mapping.version}` : null;
    return { fromRunId: r.run_id, fromVersion: r.version, ledgerSeqFrom: r.ledger_seq, ledgerSeqTo: c.seq, changed, unchanged, journals, journalsMore: more,
      mappingChange: (c.mapping?.hash ?? null) !== r.mapping_hash ? { from: was, to: now } : null };
  }

  /** FIN-RPT-04: compare two runs of the same context (mixed contexts are refused). */
  async compare(t: string, aId: string, bId: string) {
    const [a, b] = await this.tx(t, async (tx) => [await this.row(tx, t, aId), await this.row(tx, t, bId)]);
    assertSameContext(this.manifest(a!), this.manifest(b!));
    return { from: aId, to: bId, ...diffFigures(await this.open(t, a!), await this.open(t, b!)) };
  }

  /**
   * FIN-RPT-10: prepare a reissue of an issued run: a new version at the current ledger position, with the bridge from
   * the original and the reason. The original stays issued until the reissue is itself issued.
   */
  async prepareReissue(t: string, runId: string, reason: string, by: string): Promise<RunManifest> {
    if (reason.trim().length < 10) throw new FinReportError("reason_required", "say why the report is being reissued (at least 10 characters); the reason is printed with the reissue");
    const r = await this.tx(t, (tx) => this.row(tx, t, runId));
    if (r.status !== "issued") throw new FinReportError("not_issued", `run ${runId} is ${r.status}; only an issued run is reissued (a draft is simply prepared again)`, 409);
    const [open] = await this.tx(t, (tx) => tx<{ run_id: string; status: string }[]>`
      SELECT run_id, status FROM reporting.report_runs WHERE tenant_id = ${t} AND supersedes = ${runId} AND status IN ('draft', 'reviewed')`);
    if (open) throw new FinReportError("reissue_open", `a reissue of this run is already ${open.status} (${open.run_id}); finish or discard it first`, 409);
    const m = this.manifest(r);
    const computed = await this.compute(t, r.book_id, this.paramsOf(m));
    if (computed.book.framework !== r.framework) throw new FinReportError("mixed_context",
      `the book's framework changed from ${r.framework} to ${computed.book.framework}; that is a new report under the new framework, not a correction of this one`, 409);
    const bridge = await this.bridgeOf(t, r, computed);
    if (!bridge.changed.length && !bridge.mappingChange) throw new FinReportError("no_change", "nothing in the statements has changed since this run was issued; there is nothing to reissue", 409);
    return this.insert(t, r.book_id, { seriesId: r.series_id, version: r.version + 1, supersedes: r.run_id, purpose: r.purpose,
      title: r.title, reason: reason.trim().slice(0, 1000), bridge, by, computed });
  }

  /** Review: a person other than the preparer confirms the checks and accepts any gap with a note. */
  async review(t: string, runId: string, by: string, note: string): Promise<RunManifest> {
    const r0 = await this.tx(t, (tx) => this.row(tx, t, runId));
    const standing = await this.standingOf(t, r0);
    return this.tx(t, async (tx) => {
      const r = await this.row(tx, t, runId, true);
      if (r.status !== "draft") throw new FinReportError("bad_status", `run ${runId} is ${r.status}; only a draft is reviewed`, 409);
      if (r.prepared_by === by) throw new FinReportError("maker_checker", "the preparer cannot review their own run; another person reviews it", 403);
      if (r.checks_failed) throw new FinReportError("checks_failed", `${r.checks_failed} balance or reconciliation check(s) failed; correct the books and prepare the run again`, 409);
      if (standing.state === "stale") throw new FinReportError("stale", `this run is stale: ${standing.reasons.join("; ")}. Prepare it again (or reissue) before review`, 409);
      if (r.gaps && note.trim().length < 5) throw new FinReportError("gap_note_required", `the run shows ${r.gaps} gap(s) (unmapped accounts or unavailable statements); say in the review note why it can still be issued`);
      return this.manifest((await tx<RunRow[]>`UPDATE reporting.report_runs SET status = 'reviewed', reviewed_by = ${by}, reviewed_at = now(), review_note = ${note.trim().slice(0, 1000) || null}
        WHERE tenant_id = ${t} AND run_id = ${runId} RETURNING *`)[0]!);
    });
  }

  /** Issue: a person other than the preparer releases a reviewed run, after a replay reproduces it. A reissue supersedes its original. */
  async issue(t: string, runId: string, by: string): Promise<RunManifest> {
    const r0 = await this.tx(t, (tx) => this.row(tx, t, runId));
    if (r0.status !== "reviewed") throw new FinReportError("bad_status", `run ${runId} is ${r0.status}; only a reviewed run is issued`, 409);
    if (r0.prepared_by === by) throw new FinReportError("maker_checker", "the preparer cannot issue their own run", 403);
    const standing = await this.standingOf(t, r0);
    if (standing.state === "stale") throw new FinReportError("stale", `this run went stale after review: ${standing.reasons.join("; ")}. Prepare it again`, 409);
    const replay = await this.replay(t, runId);
    if (!replay.matches) throw new FinReportError("replay_mismatch", `the run does not reproduce from its pinned sources (${replay.problem ?? `expected ${replay.expected}, reproduced ${replay.reproduced}, ledger ${replay.ledgerMatches ? "matches" : "does not match"}`}); it cannot be issued`, 409);
    return this.tx(t, async (tx) => {
      const r = await this.row(tx, t, runId, true);
      if (r.status !== "reviewed") throw new FinReportError("bad_status", `run ${runId} is ${r.status}; only a reviewed run is issued`, 409);
      if (r.supersedes) {
        const o = await this.row(tx, t, r.supersedes, true);
        if (o.status !== "issued") throw new FinReportError("bad_status", `the run this reissue replaces is ${o.status}`, 409);
        await tx`UPDATE reporting.report_runs SET status = 'superseded', superseded_by = ${runId} WHERE tenant_id = ${t} AND run_id = ${o.run_id}`;
      }
      return this.manifest((await tx<RunRow[]>`UPDATE reporting.report_runs SET status = 'issued', issued_by = ${by}, issued_at = now()
        WHERE tenant_id = ${t} AND run_id = ${runId} RETURNING *`)[0]!);
    });
  }

  /** Discard a draft or reviewed run (its preparer or reviewer); an issued run is never discarded, only reissued. */
  async discard(t: string, runId: string, by: string, note: string): Promise<RunManifest> {
    return this.tx(t, async (tx) => {
      const r = await this.row(tx, t, runId, true);
      if (r.status !== "draft" && r.status !== "reviewed") throw new FinReportError("bad_status", `run ${runId} is ${r.status}; only a draft or reviewed run is discarded`, 409);
      if (note.trim().length < 3) throw new FinReportError("note_required", "say why the run is discarded");
      return this.manifest((await tx<RunRow[]>`UPDATE reporting.report_runs SET status = 'discarded', discarded_by = ${by}, discarded_at = now(), discard_note = ${note.trim().slice(0, 500)}
        WHERE tenant_id = ${t} AND run_id = ${runId} RETURNING *`)[0]!);
    });
  }

  /** Export the frozen statements of a run (never recomputed), named by run and version, with the run's manifest in a JSON export. */
  async exportRun(t: string, runId: string, format: "csv" | "json"): Promise<ExportFile> {
    const r = await this.tx(t, (tx) => this.row(tx, t, runId));
    const f = this.fin.exportStatements(await this.open(t, r), format);
    const stem = `report-run-${r.run_id.slice(0, 8)}-v${r.version}${r.status === "issued" ? "" : `-${r.status}`}`;
    if (format === "csv") return { ...f, filename: `${stem}.csv` };
    const content = JSON.stringify({ manifest: { ...this.manifest(r), bridge: r.bridge }, statements: JSON.parse(f.content) }, null, 2) + "\n";
    return { ...f, filename: `${stem}.json`, content, sha256: sha256(content) };
  }

  /**
   * FIN-RPT-17: the reporting review view: every run of the book with its standing, checks and gaps, newest first, and
   * what needs attention (stale issued runs, drafts waiting for review, reviewed runs waiting for issue).
   */
  async reviewView(t: string, bookId: string) {
    const rows = await this.tx(t, (tx) => tx<RunRow[]>`SELECT * FROM reporting.report_runs WHERE tenant_id = ${t} AND book_id = ${bookId} ORDER BY prepared_at DESC, version DESC`);
    const runs = [];
    for (const r of rows) {
      const live = r.status === "draft" || r.status === "reviewed" || r.status === "issued";
      const standing = live ? await this.standingOf(t, r) : null;
      const bundle = live ? await this.open(t, r) : null;
      runs.push({ ...this.manifest(r), standing, checks: bundle ? failedChecks(bundle) : [], gapList: bundle ? gapsOf(bundle) : [], bridge: r.bridge ? {
        changed: r.bridge.changed.length, unchanged: r.bridge.unchanged, journals: r.bridge.journals.length + r.bridge.journalsMore, mappingChange: r.bridge.mappingChange } : null });
    }
    const attention = {
      staleIssued: runs.filter((r) => r.status === "issued" && r.standing?.state === "stale").map((r) => r.runId),
      awaitingReview: runs.filter((r) => r.status === "draft").map((r) => r.runId),
      awaitingIssue: runs.filter((r) => r.status === "reviewed").map((r) => r.runId),
    };
    return { bookId, runs, attention };
  }
}
