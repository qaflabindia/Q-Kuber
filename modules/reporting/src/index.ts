/**
 * Reporting module: read models projected from GL events, and the statements built on them
 * (design section 8). Amounts are summed as NUMERIC in PostgreSQL and returned as bigint.
 * Every figure can be drilled through to its journal lines.
 */
import type { Sql, TransactionSql } from "postgres";
import { isToken, type TenantKeys } from "@kuber/crypto";
import { canonical, entityTypeOn, formatINR, sha256, uuid, type Envelope, type EventData } from "@kuber/contracts";
import { once, tenantRlsFor, type EventStore, type Migration, type Projection } from "@kuber/eventstore";
import type { DaybookFilter } from "@kuber/contracts";
import { searchDaybook, type DaybookView } from "./daybook.ts";
import { CERTIFYING_KINDS, FinReportError, FinReports, METRIC_CERT_MIGRATION, SnapshotCertificationSource } from "./fin/index.ts";

import { REPORT_RUN_MIGRATION, ReportRuns } from "./runs.ts";
export * from "./fin/index.ts";
export * from "./daybook.ts";
export * from "./runs.ts";

export const REPORTING_MIGRATIONS: Migration[] = [{
  id: "reporting-001",
  sql: `
CREATE SCHEMA IF NOT EXISTS reporting;
CREATE TABLE reporting.accounts (
  tenant_id TEXT NOT NULL, book_id TEXT NOT NULL, account_id TEXT NOT NULL, name TEXT NOT NULL, nature TEXT NOT NULL,
  parent_id TEXT, taxonomy_tag TEXT, PRIMARY KEY (tenant_id, book_id, account_id));
CREATE TABLE reporting.lines (
  tenant_id TEXT NOT NULL, book_id TEXT NOT NULL, journal_id TEXT NOT NULL, line_no INT NOT NULL, seq INT NOT NULL,
  txn_date DATE NOT NULL, account_id TEXT NOT NULL, amount NUMERIC(22,0) NOT NULL, party_id TEXT, dimensions JSONB NOT NULL,
  narration TEXT NOT NULL, provisional BOOLEAN NOT NULL, reverses TEXT, principal TEXT NOT NULL,
  PRIMARY KEY (tenant_id, journal_id, line_no));
CREATE INDEX lines_book_account ON reporting.lines (tenant_id, book_id, account_id, txn_date);
CREATE TABLE reporting.checkpoints (
  tenant_id TEXT NOT NULL, book_id TEXT NOT NULL, seq INT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (tenant_id, book_id));
` + tenantRlsFor("reporting"),
}, {
  id: "reporting-002-daily-balances",
  sql: `
-- One row per account per day: statements aggregate days, not journal lines.
CREATE TABLE reporting.daily (
  tenant_id TEXT NOT NULL, book_id TEXT NOT NULL, account_id TEXT NOT NULL, txn_date DATE NOT NULL,
  net NUMERIC(22,0) NOT NULL DEFAULT 0, dr NUMERIC(22,0) NOT NULL DEFAULT 0, cr NUMERIC(22,0) NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, book_id, account_id, txn_date));
INSERT INTO reporting.daily
  SELECT tenant_id, book_id, account_id, txn_date, SUM(amount),
         COALESCE(SUM(CASE WHEN amount > 0 THEN amount END), 0), COALESCE(SUM(CASE WHEN amount < 0 THEN -amount END), 0)
  FROM reporting.lines GROUP BY 1, 2, 3, 4;
ALTER TABLE reporting.daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE reporting.daily FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reporting.daily
  USING (tenant_id = current_setting('kuber.tenant', true)) WITH CHECK (tenant_id = current_setting('kuber.tenant', true));
CREATE POLICY system_scope ON reporting.daily TO kuber_system_scope USING (true) WITH CHECK (true);
`,
}, {
  id: "reporting-003-voucher-type",
  sql: `
-- Closing vouchers move the year's income and expenses into retained surplus; income-statement
-- reports add them back so a closed year still shows what it earned and spent.
ALTER TABLE reporting.lines ADD COLUMN voucher_type TEXT NOT NULL DEFAULT 'journal';
CREATE INDEX lines_closing ON reporting.lines (tenant_id, book_id, txn_date) WHERE voucher_type = 'closing';
`,
}, {
  id: "reporting-004-confirmations",
  sql: `
-- Provisional journals confirmed by a statement line (JournalConfirmed). Kept separately as well as
-- applied to lines, so a confirmation projected before its journal still takes effect.
CREATE TABLE reporting.confirmations (
  tenant_id TEXT NOT NULL, book_id TEXT NOT NULL, journal_id TEXT NOT NULL, source TEXT NOT NULL,
  PRIMARY KEY (tenant_id, journal_id));
ALTER TABLE reporting.confirmations ENABLE ROW LEVEL SECURITY;
ALTER TABLE reporting.confirmations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reporting.confirmations
  USING (tenant_id = current_setting('kuber.tenant', true)) WITH CHECK (tenant_id = current_setting('kuber.tenant', true));
CREATE POLICY system_scope ON reporting.confirmations TO kuber_system_scope USING (true) WITH CHECK (true);
`,
}, {
  id: "reporting-005-account-scd",
  sql: `
-- Account versions are immutable CDC snapshots. GL stream_version orders SCD revisions.
CREATE TABLE reporting.account_versions (
  tenant_id TEXT NOT NULL, book_id TEXT NOT NULL, account_id TEXT NOT NULL, stream_version INT NOT NULL,
  event_id TEXT NOT NULL, effective_at TIMESTAMPTZ NOT NULL, snapshot JSONB NOT NULL,
  PRIMARY KEY (tenant_id, book_id, account_id, stream_version));
INSERT INTO reporting.account_versions (tenant_id,book_id,account_id,stream_version,event_id,effective_at,snapshot)
  SELECT tenant_id,book_id,account_id,0,'reporting-005-backfill','-infinity'::timestamptz,
    jsonb_build_object('accountId',account_id,'name',name,'nature',nature,'parentId',parent_id,'taxonomyTag',taxonomy_tag,
      'isGroupAccount',false,'isContra',false,'isControl',false,'isCashLike',false,'requiredDims','[]'::jsonb)
  FROM reporting.accounts ON CONFLICT DO NOTHING;
CREATE INDEX account_versions_asof ON reporting.account_versions (tenant_id, book_id, account_id, effective_at);
ALTER TABLE reporting.account_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE reporting.account_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reporting.account_versions
  USING (tenant_id = current_setting('kuber.tenant', true)) WITH CHECK (tenant_id = current_setting('kuber.tenant', true));
CREATE POLICY system_scope ON reporting.account_versions TO kuber_system_scope USING (true) WITH CHECK (true);
`,
}, {
  id: "reporting-scale-001-journal-heads",
  // Recent journals are chosen from one row per journal (its first line) by seq, then only their
  // lines are read (F11); drill-through pages follow the (txn_date, seq, line_no) order.
  sql: `
CREATE INDEX IF NOT EXISTS lines_journal_heads ON reporting.lines (tenant_id, book_id, seq DESC) WHERE line_no = 1;
CREATE INDEX IF NOT EXISTS lines_drill_page ON reporting.lines (tenant_id, book_id, account_id, txn_date, seq, line_no);`,
}, {
  id: "reporting-ops-001-freshness-snapshots",
  sql: `
-- Journals projected per book: equal to the checkpoint seq exactly when no journal below it is
-- missing (seqs are contiguous per book), so "caught up" is provable in O(1).
ALTER TABLE reporting.checkpoints ADD COLUMN journals INT NOT NULL DEFAULT 0;
UPDATE reporting.checkpoints c SET journals = (SELECT count(DISTINCT seq) FROM reporting.lines l
  WHERE l.tenant_id = c.tenant_id AND l.book_id = c.book_id);
CREATE INDEX lines_book_seq ON reporting.lines (tenant_id, book_id, seq);
-- Certified report snapshots: statement + positions, sealed; content_hash reproduces from the ledger.
CREATE TABLE reporting.snapshots (
  tenant_id TEXT NOT NULL, snapshot_id TEXT NOT NULL, book_id TEXT NOT NULL, kind TEXT NOT NULL,
  seq INT NOT NULL, content_hash TEXT NOT NULL, body TEXT NOT NULL, taken_by TEXT NOT NULL,
  taken_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id, snapshot_id));
ALTER TABLE reporting.snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE reporting.snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reporting.snapshots
  USING (tenant_id = current_setting('kuber.tenant', true)) WITH CHECK (tenant_id = current_setting('kuber.tenant', true));
CREATE POLICY system_scope ON reporting.snapshots TO kuber_system_scope USING (true) WITH CHECK (true);
`,
}, {
  id: "reporting-005-investor-publication",
  // Role model v2: investors read certified snapshots published to them, and nothing else.
  sql: `
ALTER TABLE reporting.snapshots ADD COLUMN published_to_investors BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN published_by TEXT, ADD COLUMN published_at TIMESTAMPTZ;
CREATE INDEX snapshots_published ON reporting.snapshots (tenant_id, taken_at) WHERE published_to_investors;
`,
}, {
  id: "reporting-006-snapshot-withdrawal",
  // FIN-CLS-04: a reopened period's certified snapshots are withdrawn: no longer published, and marked so wherever they are still read.
  sql: `
ALTER TABLE reporting.snapshots ADD COLUMN withdrawn_at TIMESTAMPTZ, ADD COLUMN withdrawn_reason TEXT;
`,
},
// FIN-RPT-02: metric definition versions whose golden test passed (design 8.4).
METRIC_CERT_MIGRATION, {
  id: "reporting-007-daybook-search",
  // The day book search (searchDaybook): a line's foreign-currency detail (FIN-GL-04 fx: currency, amount, rate,
  // kind) is projected so journals can be filtered by original currency; journal heads are ordered by date for
  // the date-sorted day book; reversals are found from the journal they reverse. Existing foreign lines get
  // their fx from the ledger once per book, on the book's first day book search (daybook_backfills marks it
  // done; a replay also fills a missing fx without re-adding day totals).
  // Saved views are members' named filters, not a read model: a rebuild keeps them. The application role
  // does not delete rows, so a deleted view is marked deleted.
  sql: `
ALTER TABLE reporting.lines ADD COLUMN fx JSONB, ADD COLUMN reporting JSONB;
CREATE INDEX lines_heads_by_date ON reporting.lines (tenant_id, book_id, txn_date DESC, seq DESC) WHERE line_no = 1;
CREATE INDEX lines_reverses ON reporting.lines (tenant_id, book_id, reverses) WHERE line_no = 1 AND reverses IS NOT NULL;
CREATE INDEX lines_fx_currency ON reporting.lines (tenant_id, book_id, (fx->>'currency')) WHERE fx IS NOT NULL;
CREATE TABLE reporting.daybook_views (
  tenant_id TEXT NOT NULL, book_id TEXT NOT NULL, view_id TEXT NOT NULL, owner TEXT NOT NULL, name TEXT NOT NULL,
  query TEXT NOT NULL, shared BOOLEAN NOT NULL DEFAULT false, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), deleted_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, view_id));
CREATE INDEX daybook_views_book ON reporting.daybook_views (tenant_id, book_id);
CREATE TABLE reporting.daybook_backfills (
  tenant_id TEXT NOT NULL, book_id TEXT NOT NULL, lines INT NOT NULL, done_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, book_id));
ALTER TABLE reporting.daybook_backfills ENABLE ROW LEVEL SECURITY;
ALTER TABLE reporting.daybook_backfills FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reporting.daybook_backfills
  USING (tenant_id = current_setting('kuber.tenant', true)) WITH CHECK (tenant_id = current_setting('kuber.tenant', true));
CREATE POLICY system_scope ON reporting.daybook_backfills TO kuber_system_scope USING (true) WITH CHECK (true);
ALTER TABLE reporting.daybook_views ENABLE ROW LEVEL SECURITY;
ALTER TABLE reporting.daybook_views FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reporting.daybook_views
  USING (tenant_id = current_setting('kuber.tenant', true)) WITH CHECK (tenant_id = current_setting('kuber.tenant', true));
CREATE POLICY system_scope ON reporting.daybook_views TO kuber_system_scope USING (true) WITH CHECK (true);
`,
}, REPORT_RUN_MIGRATION];

/** Largest drill-through page. */
export const MAX_DRILL = 1000;

export interface Row { label: string; amount: bigint; accountId?: string; section?: string }
export interface Statement { title: string; rows: Row[]; totals: Record<string, bigint>; basis?: ReportBasis }

/**
 * What a statement was computed from. Every figure of one statement comes from one database
 * snapshot, in which the projection had applied journals 1..projectedSeq and the ledger held
 * ledgerSeq. `fresh` means nothing was missing: lag 0 and no gap below projectedSeq.
 */
export interface ReportBasis {
  bookId: string; projectedSeq: number; ledgerSeq: number; lag: number; contiguous: boolean; fresh: boolean;
  /** GL chain hash of journal projectedSeq (ties the report to the hash-chained ledger). */
  projectedHash: string | null;
  /** Set when the statement was recomputed at a fixed ledger position (snapshot reproduction). */
  atSeq?: number;
  computedAt: string;
}

/**
 * freshness: "any" (default) reports whatever is projected and discloses the lag; "require"
 * refuses a stale projection; "wait" waits up to timeoutMs for it to catch up, then refuses.
 */
export interface ReportOptions { freshness?: "any" | "require" | "wait"; timeoutMs?: number; pollMs?: number }

export class StaleReportError extends Error {
  readonly code = "stale_report";
  constructor(public basis: ReportBasis) {
    super(`report projection for book ${basis.bookId} is not caught up: projected ${basis.projectedSeq} of ${basis.ledgerSeq} journal(s)${basis.contiguous ? "" : ", with gaps"}`);
  }
}

export type CertifiableKind = "trial-balance" | "profit-and-loss" | "balance-sheet";
export interface ReportParams { from?: string | null; to?: string | null; asOf?: string | null }

export interface CertifiedSnapshot {
  snapshotId: string; tenantId: string; bookId: string; kind: CertifiableKind; params: ReportParams;
  seq: number; ledgerHash: string | null; contentHash: string; takenBy: string; takenAt: string;
  statement: { title: string; rows: (Omit<Row, "amount"> & { amount: string })[]; totals: Record<string, string> };
}

const serialize = (s: Statement) => ({
  title: s.title, rows: s.rows.map((r) => ({ ...r, amount: r.amount.toString() })),
  totals: Object.fromEntries(Object.entries(s.totals).map(([k, v]) => [k, v.toString()])),
});
/** Hash of what a certified report states, and of the ledger position it states it at. */
const contentHashOf = (x: { bookId: string; kind: string; params: ReportParams; seq: number; ledgerHash: string | null; statement: unknown }) =>
  sha256(canonical({ bookId: x.bookId, kind: x.kind, params: x.params, seq: x.seq, ledgerHash: x.ledgerHash, statement: x.statement }));
export const snapshotCtx = (snapshotId: string) => `reporting.snapshots.body|${snapshotId}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function renderText(s: Statement): string {
  const w = Math.max(24, ...s.rows.map((r) => r.label.length), ...Object.keys(s.totals).map((k) => k.length));
  const line = "-".repeat(w + 20);
  return [s.title, line, ...s.rows.map((r) => `${r.label.padEnd(w)} ${formatINR(r.amount).padStart(19)}`), line,
    ...Object.entries(s.totals).map(([k, v]) => `${k.padEnd(w)} ${formatINR(v).padStart(19)}`)].join("\n");
}

export class Reporting {
  /**
   * FIN-RPT-01/02: mapped statements, KPIs, drill-down and export. Certified periods come from
   * `fin.certification` (reporting.snapshots of kind close/report until the close workflow sets its own).
   */
  readonly fin: FinReports;
  /** FIN-RPT-04/10/17: frozen report runs with a manifest, review and issue, staleness, impact and reissue. */
  readonly runs: ReportRuns;
  constructor(private sql: Sql, private store: EventStore) {
    const certification = new SnapshotCertificationSource(
      (t, b) => this.store.tenantTx(t, (tx) => tx<{ snapshot_id: string; kind: string; seq: number; content_hash: string; body: string; taken_by: string; taken_at: Date }[]>`
        SELECT snapshot_id, kind, seq, content_hash, body, taken_by, taken_at FROM reporting.snapshots
        WHERE tenant_id = ${t} AND book_id = ${b} AND kind = ANY(${[...CERTIFYING_KINDS]}) ORDER BY seq DESC, taken_at DESC`),
      async (t, id, body) => (await this.store.keys(t)).openText(body, snapshotCtx(id)));
    this.fin = new FinReports(sql, (t, b, opts, fn) => this.inSnapshot(t, b, opts, fn as never), certification);
    this.runs = new ReportRuns(store, this.fin);
  }

  handler = async (env: Envelope): Promise<void> => {
    if (!["BookOpened", "AccountAdded", "AccountControlsChanged", "JournalPosted", "JournalConfirmed"].includes(env.type)) return;
    await once(this.store, "reporting", env, (tx) => this.project(tx, env));
  };

  private async project(tx: TransactionSql, env: Envelope) {
    const t = env.meta.tenantId;
    if (env.type === "BookOpened" || env.type === "AccountAdded") {
      const bookId = (env.data as { bookId: string }).bookId;
      const accs = env.type === "BookOpened" ? (env.data as EventData<"BookOpened">).accounts : [(env.data as EventData<"AccountAdded">).account];
      for (const a of accs) {
        await tx`INSERT INTO reporting.accounts VALUES (${t}, ${bookId}, ${a.accountId}, ${a.name}, ${a.nature}, ${a.parentId ?? null}, ${a.taxonomyTag ?? null})
                 ON CONFLICT DO NOTHING`;
        await tx`INSERT INTO reporting.account_versions (tenant_id,book_id,account_id,stream_version,event_id,effective_at,snapshot)
          VALUES (${t},${bookId},${a.accountId},${env.streamVersion},${env.eventId},${env.recordedAt},${JSON.stringify(a)}::jsonb) ON CONFLICT DO NOTHING`;
      }
      return;
    }
    if (env.type === "AccountControlsChanged") {
      // A statement mapping change (FIN-MDM-02) regroups the account in statements from now on;
      // the previous mapping stays in the event history.
      const c = env.data as EventData<"AccountControlsChanged">;
      if (c.taxonomyTag !== undefined) await tx`UPDATE reporting.accounts SET taxonomy_tag = ${c.taxonomyTag} WHERE tenant_id = ${t} AND book_id = ${c.bookId} AND account_id = ${c.accountId}`;
      const [prior] = await tx<{snapshot:Record<string,unknown>}[]>`SELECT snapshot FROM reporting.account_versions WHERE tenant_id=${t} AND book_id=${c.bookId} AND account_id=${c.accountId} ORDER BY stream_version DESC LIMIT 1`;
      const snapshot = { ...(prior?.snapshot ?? {}), ...(c.taxonomyTag !== undefined ? { taxonomyTag: c.taxonomyTag } : {}), ...(c.requiredDims !== undefined ? { requiredDims: c.requiredDims } : {}) };
      await tx`INSERT INTO reporting.account_versions (tenant_id,book_id,account_id,stream_version,event_id,effective_at,snapshot)
        VALUES (${t},${c.bookId},${c.accountId},${env.streamVersion},${env.eventId},${env.recordedAt},${JSON.stringify(snapshot)}::jsonb) ON CONFLICT DO NOTHING`;
      return;
    }
    if (env.type === "JournalConfirmed") {
      const c = env.data as EventData<"JournalConfirmed">;
      await tx`INSERT INTO reporting.confirmations VALUES (${t}, ${c.bookId}, ${c.journalId}, ${c.source}) ON CONFLICT DO NOTHING`;
      await tx`UPDATE reporting.lines SET provisional = false WHERE tenant_id = ${t} AND journal_id = ${c.journalId}`;
      return;
    }
    const d = env.data as EventData<"JournalPosted">;
    const [conf] = d.provisional
      ? await tx`SELECT 1 FROM reporting.confirmations WHERE tenant_id = ${t} AND journal_id = ${d.journalId}` : [];
    const provisional = d.provisional && !conf;
    // Narrations are sealed; amounts, dates and account codes stay queryable for statements.
    const narration = (await this.store.keys(t)).seal(d.narration, narrationCtx(d.journalId));
    // All of the journal's lines in one statement, then the day totals of the lines that were new in one more:
    // a statement each was a round trip, the largest share of this handler's cost. A replayed journal inserts
    // nothing and therefore adds nothing to the day totals.
    const principal = env.meta.principal, vt = d.voucherType ?? "journal";
    const ins = await tx<{ line_no: number; inserted: boolean }[]>`
      INSERT INTO reporting.lines (tenant_id, book_id, journal_id, line_no, seq, txn_date, account_id, amount, party_id, dimensions, narration, provisional, reverses, principal, voucher_type, fx, reporting)
      SELECT ${t}, ${d.bookId}, ${d.journalId}, n, ${d.seq}, ${d.txnDate}::date, a, am::numeric, p, dim::jsonb, ${narration}, ${provisional}, ${d.reverses ?? null}, ${principal}, ${vt}, fxj::jsonb, repj::jsonb
      FROM unnest(${d.lines.map((_, k) => k + 1)}::int[], ${d.lines.map((l) => l.accountId)}::text[], ${d.lines.map((l) => l.amount)}::text[],
                  ${d.lines.map((l) => l.partyId ?? null)}::text[], ${d.lines.map((l) => JSON.stringify(l.dimensions))}::text[],
                  ${d.lines.map((l) => (l.fx ? JSON.stringify(l.fx) : null))}::text[],
                  ${d.lines.map((l) => { const r = (l as { reporting?: unknown }).reporting; return r ? JSON.stringify(r) : null; })}::text[]) AS x(n, a, am, p, dim, fxj, repj)
      ON CONFLICT (tenant_id, journal_id, line_no) DO UPDATE SET fx = COALESCE(reporting.lines.fx, EXCLUDED.fx), reporting = COALESCE(reporting.lines.reporting, EXCLUDED.reporting)
        WHERE (reporting.lines.fx IS NULL AND EXCLUDED.fx IS NOT NULL) OR (reporting.lines.reporting IS NULL AND EXCLUDED.reporting IS NOT NULL)
      RETURNING line_no, (xmax = 0) AS inserted`;
    // A replayed journal inserts nothing (at most it fills a line's missing fx), so it adds nothing to the day totals.
    const added = ins.filter((r) => r.inserted);
    const fresh = added.length > 0, isNew = new Set(added.map((r) => r.line_no));
    const day = new Map<string, { net: bigint; dr: bigint; cr: bigint }>();
    d.lines.forEach((l, k) => {
      if (!isNew.has(k + 1)) return;
      const amt = BigInt(l.amount), cur = day.get(l.accountId) ?? { net: 0n, dr: 0n, cr: 0n };
      day.set(l.accountId, { net: cur.net + amt, dr: cur.dr + (amt > 0n ? amt : 0n), cr: cur.cr + (amt < 0n ? -amt : 0n) });
    });
    if (day.size) {
      const rows = [...day.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));        // one lock order for concurrent journals
      await tx`INSERT INTO reporting.daily (tenant_id, book_id, account_id, txn_date, net, dr, cr)
               SELECT ${t}, ${d.bookId}, a, ${d.txnDate}::date, net::numeric, dr::numeric, cr::numeric
               FROM unnest(${rows.map(([a]) => a)}::text[], ${rows.map(([, v]) => v.net.toString())}::text[], ${rows.map(([, v]) => v.dr.toString())}::text[], ${rows.map(([, v]) => v.cr.toString())}::text[]) AS x(a, net, dr, cr)
               ON CONFLICT (tenant_id, book_id, account_id, txn_date) DO UPDATE SET
                 net = reporting.daily.net + EXCLUDED.net, dr = reporting.daily.dr + EXCLUDED.dr, cr = reporting.daily.cr + EXCLUDED.cr`;
    }
    if (!fresh) return;
    await tx`INSERT INTO reporting.checkpoints (tenant_id, book_id, seq, hash, journals) VALUES (${t}, ${d.bookId}, ${d.seq}, ${d.hash}, 1)
             ON CONFLICT (tenant_id, book_id) DO UPDATE SET
               seq = GREATEST(reporting.checkpoints.seq, EXCLUDED.seq),
               hash = CASE WHEN EXCLUDED.seq > reporting.checkpoints.seq THEN EXCLUDED.hash ELSE reporting.checkpoints.hash END,
               journals = reporting.checkpoints.journals + 1`;
  }

  /** The reporting read model, described for `ops rebuild reporting` (replay of GL events). */
  readonly projection: Projection = {
    name: "reporting", consumer: "reporting",
    // account_versions is an immutable event-history ledger, not a disposable read model. A reporting
    // projection rebuild must preserve it; replay uses ON CONFLICT DO NOTHING to remain idempotent.
    tables: ["reporting.accounts", "reporting.lines", "reporting.daily", "reporting.checkpoints", "reporting.confirmations"],
    replay: ["BookOpened", "AccountAdded", "AccountControlsChanged", "JournalPosted", "JournalConfirmed"],
    inboxTypes: ["BookOpened", "AccountAdded", "AccountControlsChanged", "JournalPosted", "JournalConfirmed"],
    apply: (tx, env) => this.project(tx, env),
    fingerprint: async (tx, t) => ({
      accounts: await tx`SELECT book_id, account_id, name, nature, parent_id, taxonomy_tag FROM reporting.accounts WHERE tenant_id = ${t} ORDER BY 1, 2`,
      // narration is sealed with a fresh nonce on every projection: compare everything else
      lines: await tx`SELECT book_id, journal_id, line_no, seq, txn_date::text, account_id, amount::text, party_id, dimensions, provisional, reverses, principal, voucher_type, fx, reporting
                      FROM reporting.lines WHERE tenant_id = ${t} ORDER BY 2, 3`,
      daily: await tx`SELECT book_id, account_id, txn_date::text, net::text, dr::text, cr::text FROM reporting.daily WHERE tenant_id = ${t} ORDER BY 1, 2, 3`,
      checkpoints: await tx`SELECT book_id, seq, hash, journals FROM reporting.checkpoints WHERE tenant_id = ${t} ORDER BY 1`,
      confirmations: await tx`SELECT book_id, journal_id, source FROM reporting.confirmations WHERE tenant_id = ${t} ORDER BY 2`,
    }),
  };

  // ------------------------------------------------------------------ freshness and snapshots

  /** Freshness of a book's projection, measured inside `tx` (so it describes that snapshot). */
  private async basisIn(tx: TransactionSql, tenantId: string, bookId: string, atSeq?: number): Promise<ReportBasis> {
    const [c] = await tx<{ seq: number; hash: string; journals: number }[]>`
      SELECT seq, hash, journals FROM reporting.checkpoints WHERE tenant_id = ${tenantId} AND book_id = ${bookId}`;
    // seq n is the n-th JournalPosted of the book stream (GL numbers journals contiguously)
    const [l] = await tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM es.events WHERE tenant_id = ${tenantId} AND stream_id = ${`${tenantId}/book/${bookId}`} AND type = 'JournalPosted'`;
    const ledgerSeq = l!.n, computedAt = new Date().toISOString();
    if (atSeq !== undefined) {
      // Reproduction at a fixed position: every journal 1..atSeq must be in the projection.
      const [a] = await tx<{ n: number }[]>`
        SELECT count(DISTINCT seq)::int AS n FROM reporting.lines WHERE tenant_id = ${tenantId} AND book_id = ${bookId} AND seq <= ${atSeq}`;
      const contiguous = a!.n === atSeq;
      return { bookId, projectedSeq: atSeq, ledgerSeq, lag: ledgerSeq - (c?.seq ?? 0), contiguous, fresh: contiguous,
        projectedHash: null, atSeq, computedAt };
    }
    const projectedSeq = c?.seq ?? 0, contiguous = (c?.journals ?? 0) === projectedSeq;
    return { bookId, projectedSeq, ledgerSeq, lag: ledgerSeq - projectedSeq, contiguous, fresh: contiguous && ledgerSeq === projectedSeq,
      projectedHash: c?.hash ?? null, computedAt };
  }

  /**
   * Run `fn` in one read-only REPEATABLE READ snapshot with the basis measured in that snapshot,
   * honouring the freshness option (refuse, or wait and retry in a new snapshot).
   */
  private async inSnapshot<T>(tenantId: string, bookId: string, opts: ReportOptions & { atSeq?: number },
                              fn: (tx: TransactionSql, basis: ReportBasis) => Promise<T>): Promise<T> {
    const mode = opts.freshness ?? "any";
    const deadline = Date.now() + (mode === "wait" ? opts.timeoutMs ?? 10_000 : 0);
    for (;;) {
      const r = await (this.sql.begin("isolation level repeatable read read only", async (tx) => {
        await tx`SELECT set_config('kuber.tenant', ${tenantId}, true)`;
        const basis = await this.basisIn(tx, tenantId, bookId, opts.atSeq);
        if (mode !== "any" && !basis.fresh) return { stale: basis };
        return { value: await fn(tx, basis) };
      }) as Promise<{ stale: ReportBasis } | { value: T }>);
      if ("value" in r) return r.value;
      if (Date.now() >= deadline) throw new StaleReportError(r.stale);
      await sleep(opts.pollMs ?? 50);
    }
  }

  async freshness(tenantId: string, bookId: string): Promise<ReportBasis> {
    return this.inSnapshot(tenantId, bookId, {}, async (_tx, basis) => basis);
  }

  /** Compute a statement of `kind` in one snapshot (at a fixed ledger position when atSeq is set). */
  async statement(tenantId: string, bookId: string, kind: CertifiableKind, p: ReportParams, opts: ReportOptions & { atSeq?: number } = {}): Promise<Statement> {
    return this.inSnapshot(tenantId, bookId, opts, async (tx, basis) => {
      const at = opts.atSeq;
      const st = kind === "trial-balance" ? await this.tb(tx, tenantId, bookId, p.asOf ?? p.to ?? null, at)
        : kind === "balance-sheet" ? await this.bs(tx, tenantId, bookId, p.asOf ?? p.to ?? null, at)
        : await this.pl(tx, tenantId, bookId, p.from ?? null, p.to ?? null, at);
      return { ...st, basis };
    });
  }

  /**
   * Certified snapshot: the statement, computed from a caught-up projection in one snapshot, with
   * the ledger position and chain hash it reflects, sealed under the tenant key. Its content hash
   * can be reproduced later from the journal lines up to that position (reproduceSnapshot).
   */
  async certify(tenantId: string, bookId: string, kind: CertifiableKind, params: ReportParams, by: string,
                opts: ReportOptions = { freshness: "wait", timeoutMs: 10_000 }): Promise<CertifiedSnapshot> {
    if (!opts.freshness || opts.freshness === "any") opts = { ...opts, freshness: "require" };
    const st = await this.statement(tenantId, bookId, kind, params, opts);
    const b = st.basis!;
    const snapshotId = uuid(), takenAt = new Date().toISOString();
    const statement = serialize(st);
    const snap: CertifiedSnapshot = { snapshotId, tenantId, bookId, kind, params, seq: b.projectedSeq, ledgerHash: b.projectedHash,
      contentHash: contentHashOf({ bookId, kind, params, seq: b.projectedSeq, ledgerHash: b.projectedHash, statement }), takenBy: by, takenAt, statement };
    const body = (await this.store.keys(tenantId)).seal(JSON.stringify(snap), snapshotCtx(snapshotId));
    await this.store.tenantTx(tenantId, (tx) => tx`
      INSERT INTO reporting.snapshots (tenant_id, snapshot_id, book_id, kind, seq, content_hash, body, taken_by, taken_at)
      VALUES (${tenantId}, ${snapshotId}, ${bookId}, ${kind}, ${snap.seq}, ${snap.contentHash}, ${body}, ${by}, ${takenAt})`);
    return snap;
  }

  /**
   * A certified snapshot computed by another module (FIN-CASH-03: a bank reconciliation), stored in
   * the caller's transaction, sealed, under the same content-hash rule, so it is listed, retrieved
   * and verified like a report snapshot. Its reproduction belongs to the owning module
   * (reproduceSnapshot recomputes report kinds only).
   */
  async storeSnapshot(tx: TransactionSql, s: { tenantId: string; bookId: string; kind: string; params: Record<string, unknown>; seq: number; ledgerHash: string | null;
    statement: CertifiedSnapshot["statement"]; takenBy: string }): Promise<{ snapshotId: string; contentHash: string; takenAt: string }> {
    const snapshotId = uuid(), takenAt = new Date().toISOString();
    const contentHash = contentHashOf({ bookId: s.bookId, kind: s.kind, params: s.params as ReportParams, seq: s.seq, ledgerHash: s.ledgerHash, statement: s.statement });
    const snap = { snapshotId, tenantId: s.tenantId, bookId: s.bookId, kind: s.kind, params: s.params, seq: s.seq, ledgerHash: s.ledgerHash, contentHash,
      takenBy: s.takenBy, takenAt, statement: s.statement };
    const body = (await this.store.keys(s.tenantId)).seal(JSON.stringify(snap), snapshotCtx(snapshotId));
    await tx`INSERT INTO reporting.snapshots (tenant_id, snapshot_id, book_id, kind, seq, content_hash, body, taken_by, taken_at)
      VALUES (${s.tenantId}, ${snapshotId}, ${s.bookId}, ${s.kind}, ${s.seq}, ${contentHash}, ${body}, ${s.takenBy}, ${takenAt})`;
    return { snapshotId, contentHash, takenAt };
  }

  /** A stored snapshot, decrypted, with its hash re-checked against its content. */
  async getSnapshot(tenantId: string, snapshotId: string): Promise<(CertifiedSnapshot & { verified: boolean; withdrawn: { at: string; reason: string } | null }) | null> {
    const [r] = await this.store.tenantTx(tenantId, (tx) => tx<{ body: string; content_hash: string; seq: number; withdrawn_at: Date | null; withdrawn_reason: string | null }[]>`
      SELECT body, content_hash, seq, withdrawn_at, withdrawn_reason FROM reporting.snapshots WHERE tenant_id = ${tenantId} AND snapshot_id = ${snapshotId}`);
    if (!r) return null;
    const snap = JSON.parse((await this.store.keys(tenantId)).openText(r.body, snapshotCtx(snapshotId))) as CertifiedSnapshot;
    const verified = snap.contentHash === r.content_hash && snap.seq === r.seq && contentHashOf(snap) === snap.contentHash;
    // A withdrawn snapshot still reproduces what was certified, but no longer stands as the period's certification.
    return { ...snap, verified, withdrawn: r.withdrawn_at ? { at: r.withdrawn_at.toISOString(), reason: r.withdrawn_reason ?? "" } : null };
  }

  async listSnapshots(tenantId: string, bookId?: string, opts: { publishedOnly?: boolean } = {}) {
    return this.store.tenantTx(tenantId, (tx) => tx<{ snapshot_id: string; book_id: string; kind: string; seq: number; content_hash: string; taken_by: string; taken_at: Date;
      published_to_investors: boolean }[]>`
      SELECT snapshot_id, book_id, kind, seq, content_hash, taken_by, taken_at, published_to_investors FROM reporting.snapshots
      WHERE tenant_id = ${tenantId} ${bookId ? tx`AND book_id = ${bookId}` : tx``} ${opts.publishedOnly ? tx`AND published_to_investors` : tx``} ORDER BY taken_at`);
  }

  /**
   * Role model v2: mark a certified snapshot published to investors (or withdraw it). `authorize`
   * runs first in the same transaction (the identity module checks snapshot.publish and records the
   * change in its audit stream), so the flag and its audit event commit together. Returns the
   * snapshot's book, or null when there is no such snapshot.
   */
  async publishSnapshot(tenantId: string, snapshotId: string, by: string, published: boolean,
                        authorize: (tx: TransactionSql, bookId: string) => Promise<void>): Promise<{ snapshotId: string; bookId: string; published: boolean } | null> {
    return this.store.tenantTx(tenantId, async (tx) => {
      const [r] = await tx<{ book_id: string; withdrawn_at: Date | null }[]>`SELECT book_id, withdrawn_at FROM reporting.snapshots WHERE tenant_id = ${tenantId} AND snapshot_id = ${snapshotId} FOR UPDATE`;
      if (!r) return null;
      if (published && r.withdrawn_at) throw new FinReportError("withdrawn", `snapshot ${snapshotId} was withdrawn when its period was reopened; publish the new certification instead`, 409);
      await authorize(tx, r.book_id);
      await tx`UPDATE reporting.snapshots SET published_to_investors = ${published}, published_by = ${by}, published_at = now()
        WHERE tenant_id = ${tenantId} AND snapshot_id = ${snapshotId}`;
      return { snapshotId, bookId: r.book_id, published };
    });
  }

  /**
   * FIN-CLS-04: withdraw certified snapshots (a reopened period), in the caller's transaction: no longer
   * published to investors, and marked withdrawn wherever they are still read (a guest's share).
   * Returns the snapshots that were published until now.
   */
  async withdrawSnapshots(tx: TransactionSql, tenantId: string, snapshotIds: string[], reason: string): Promise<string[]> {
    if (!snapshotIds.length) return [];
    const rows = await tx<{ snapshot_id: string; was: boolean }[]>`
      WITH prev AS (SELECT snapshot_id, published_to_investors AS was FROM reporting.snapshots WHERE tenant_id = ${tenantId} AND snapshot_id IN ${tx(snapshotIds)} FOR UPDATE)
      UPDATE reporting.snapshots s SET published_to_investors = false, withdrawn_at = now(), withdrawn_reason = ${reason}
      FROM prev WHERE s.tenant_id = ${tenantId} AND s.snapshot_id = prev.snapshot_id RETURNING s.snapshot_id, prev.was`;
    return rows.filter((r) => r.was).map((r) => r.snapshot_id);
  }

  /** Is this snapshot published to investors? */
  async isPublished(tenantId: string, snapshotId: string): Promise<boolean> {
    const [r] = await this.store.tenantTx(tenantId, (tx) => tx<{ p: boolean }[]>`
      SELECT published_to_investors AS p FROM reporting.snapshots WHERE tenant_id = ${tenantId} AND snapshot_id = ${snapshotId}`);
    return r?.p ?? false;
  }

  /** Books with a projection in this tenant (the portal's search space). */
  async bookIds(tenantId: string): Promise<string[]> {
    return (await this.store.tenantTx(tenantId, (tx) => tx<{ book_id: string }[]>`
      SELECT DISTINCT book_id FROM reporting.accounts WHERE tenant_id = ${tenantId} ORDER BY 1`)).map((r) => r.book_id);
  }

  /** Recompute a certified report at its ledger position and compare content hashes. */
  async reproduceSnapshot(tenantId: string, snapshotId: string) {
    const snap = await this.getSnapshot(tenantId, snapshotId);
    if (!snap) throw new Error(`no snapshot ${snapshotId}`);
    const st = await this.statement(tenantId, snap.bookId, snap.kind, snap.params, { freshness: "require", atSeq: snap.seq });
    // The ledger must still hold the same journal at that position (hash-chained, so everything before it too).
    const journal = (await this.store.readStream(tenantId, `${tenantId}/book/${snap.bookId}`))
      .find((e) => e.type === "JournalPosted" && (e.data as EventData<"JournalPosted">).seq === snap.seq);
    const ledgerMatches = snap.seq === 0 ? snap.ledgerHash === null : (journal?.data as EventData<"JournalPosted"> | undefined)?.hash === snap.ledgerHash;
    const statement = serialize(st);
    const contentHash = contentHashOf({ bookId: snap.bookId, kind: snap.kind, params: snap.params, seq: snap.seq, ledgerHash: snap.ledgerHash, statement });
    return { snapshot: snap, reproduced: statement, contentHash, ledgerMatches, matches: snap.verified && ledgerMatches && contentHash === snap.contentHash };
  }

  /** Balances per account (children rolled into their own rows; parents shown separately by the caller if needed). */
  async balances(tenantId: string, bookId: string, from: string | null, to: string | null) {
    return this.store.tenantTx(tenantId, (tx) => this.balancesIn(tx, tenantId, bookId, from, to));
  }

  /** Balances inside a given snapshot; with `atSeq`, only journals 1..atSeq count (from lines, not daily totals). */
  private async balancesIn(tx: TransactionSql, tenantId: string, bookId: string, from: string | null, to: string | null, atSeq?: number) {
    const src = atSeq === undefined
      ? tx`SELECT account_id, txn_date, net, dr, cr FROM reporting.daily WHERE tenant_id = ${tenantId} AND book_id = ${bookId}`
      : tx`SELECT account_id, txn_date, amount AS net, GREATEST(amount, 0) AS dr, GREATEST(-amount, 0) AS cr
           FROM reporting.lines WHERE tenant_id = ${tenantId} AND book_id = ${bookId} AND seq <= ${atSeq}`;
    const rows = await tx<{ account_id: string; name: string; nature: string; bal: string; dr: string; cr: string }[]>`
      SELECT a.account_id, a.name, a.nature,
             COALESCE(SUM(l.net), 0)::text AS bal, COALESCE(SUM(l.dr), 0)::text AS dr, COALESCE(SUM(l.cr), 0)::text AS cr
      FROM reporting.accounts a
      LEFT JOIN (${src}) l ON l.account_id = a.account_id
        AND (${from}::date IS NULL OR l.txn_date >= ${from}::date) AND (${to}::date IS NULL OR l.txn_date <= ${to}::date)
      WHERE a.tenant_id = ${tenantId} AND a.book_id = ${bookId}
      GROUP BY a.account_id, a.name, a.nature ORDER BY a.nature, a.account_id`;
    return rows.map((r) => ({ ...r, bal: BigInt(r.bal), dr: BigInt(r.dr), cr: BigInt(r.cr) }));
  }

  /** Statements: one snapshot each, with the basis (positions, lag) attached. See ReportOptions. */
  async trialBalance(tenantId: string, bookId: string, asOf: string | null = null, opts: ReportOptions = {}): Promise<Statement> {
    return this.statement(tenantId, bookId, "trial-balance", { asOf }, opts);
  }

  async profitAndLoss(tenantId: string, bookId: string, from: string | null, to: string | null, opts: ReportOptions = {}): Promise<Statement> {
    return this.statement(tenantId, bookId, "profit-and-loss", { from, to }, opts);
  }

  async balanceSheet(tenantId: string, bookId: string, asOf: string | null = null, opts: ReportOptions = {}): Promise<Statement> {
    return this.statement(tenantId, bookId, "balance-sheet", { asOf }, opts);
  }

  private async tb(tx: TransactionSql, tenantId: string, bookId: string, asOf: string | null, atSeq?: number): Promise<Statement> {
    const b = await this.balancesIn(tx, tenantId, bookId, null, asOf, atSeq);
    let dr = 0n, cr = 0n;
    const rows: Row[] = [];
    for (const a of b) {
      if (a.bal === 0n) continue;
      rows.push({ label: `${a.account_id}  ${a.name}  (${a.bal > 0n ? "Dr" : "Cr"})`, amount: a.bal > 0n ? a.bal : -a.bal, accountId: a.account_id, section: a.bal > 0n ? "Dr" : "Cr" });
      if (a.bal > 0n) dr += a.bal; else cr -= a.bal;
    }
    return { title: `Trial balance as of ${asOf ?? "today"}`, rows, totals: { "Total debits": dr, "Total credits": cr, "Difference (must be 0)": dr - cr } };
  }

  private async pl(tx: TransactionSql, tenantId: string, bookId: string, from: string | null, to: string | null, atSeq?: number): Promise<Statement> {
    const closing = await this.closingNetIn(tx, tenantId, bookId, from, to, atSeq);
    const b = (await this.balancesIn(tx, tenantId, bookId, from, to, atSeq)).map((a) => ({ ...a, bal: a.bal - (closing.get(a.account_id) ?? 0n) }));
    const inc = b.filter((a) => a.nature === "income" && a.bal !== 0n);
    const exp = b.filter((a) => a.nature === "expense" && a.bal !== 0n);
    const ti = inc.reduce((s, a) => s - a.bal, 0n), te = exp.reduce((s, a) => s + a.bal, 0n);
    const info = await this.fin.bookInfo?.(tenantId, bookId);
    const entityType = info && to ? entityTypeOn({ entityType: info.entityType ?? "", entityTypeChanges: info.entityTypeChanges }, to) : info?.entityType;
    const nonProfit = entityType === "nonprofit" || entityType === "government";
    return { title: `${nonProfit ? "Income and expenditure" : "Profit and loss"} ${from ?? "start"} to ${to ?? "today"}`,
      rows: [...inc.map((a) => ({ label: `Income: ${a.name}`, amount: -a.bal, accountId: a.account_id, section: "income" })), ...exp.map((a) => ({ label: `${nonProfit ? "Expenditure" : "Expense"}: ${a.name}`, amount: a.bal, accountId: a.account_id, section: "expense" }))],
      totals: { "Total income": ti, [nonProfit ? "Total expenditure" : "Total expenses"]: te, [nonProfit ? "Surplus / (deficit) for the period" : "Profit / (loss) for the period"]: ti - te } };
  }

  private async bs(tx: TransactionSql, tenantId: string, bookId: string, asOf: string | null, atSeq?: number): Promise<Statement> {
    const b = await this.balancesIn(tx, tenantId, bookId, null, asOf, atSeq);
    const pick = (n: string) => b.filter((a) => a.nature === n && a.bal !== 0n);
    const assets = pick("asset"), liabs = pick("liability"), eq = pick("equity");
    const surplus = -b.filter((a) => a.nature === "income" || a.nature === "expense").reduce((s, a) => s + a.bal, 0n);
    const ta = assets.reduce((s, a) => s + a.bal, 0n), tl = liabs.reduce((s, a) => s - a.bal, 0n);
    const te = eq.reduce((s, a) => s - a.bal, 0n) + surplus;
    const info = await this.fin.bookInfo?.(tenantId, bookId);
    const entityType = info && asOf ? entityTypeOn({ entityType: info.entityType ?? "", entityTypeChanges: info.entityTypeChanges }, asOf) : info?.entityType;
    const nonProfit = entityType === "nonprofit" || entityType === "government";
    return { title: `Balance sheet as of ${asOf ?? "today"}`,
      rows: [...assets.map((a) => ({ label: `Asset: ${a.name}`, amount: a.bal, accountId: a.account_id, section: "asset" })), ...liabs.map((a) => ({ label: `Liability: ${a.name}`, amount: -a.bal, accountId: a.account_id, section: "liability" })),
        ...eq.map((a) => ({ label: `${nonProfit ? "Accumulated fund" : "Equity"}: ${a.name}`, amount: -a.bal, accountId: a.account_id, section: nonProfit ? "fund" : "equity" })), { label: nonProfit ? "Unclosed surplus / (deficit), included in accumulated funds" : "Unclosed profit / (loss), included in equity", amount: surplus, section: nonProfit ? "fund" : "equity" }],
      totals: { "Total assets": ta, "Total liabilities": tl, [nonProfit ? "Total accumulated funds" : "Total equity"]: te,
        [nonProfit ? "Assets - liabilities - accumulated funds (must be 0)" : "Assets - liabilities - equity (must be 0)"]: ta - tl - te } };
  }

  /** Net of closing vouchers per account in a range, so income statements can add them back. */
  async closingNet(tenantId: string, bookId: string, from: string | null, to: string | null): Promise<Map<string, bigint>> {
    return this.store.tenantTx(tenantId, (tx) => this.closingNetIn(tx, tenantId, bookId, from, to));
  }

  private async closingNetIn(tx: TransactionSql, tenantId: string, bookId: string, from: string | null, to: string | null, atSeq?: number): Promise<Map<string, bigint>> {
    const rows = await tx<{ account_id: string; net: string }[]>`
      SELECT account_id, SUM(amount)::text AS net FROM reporting.lines
      WHERE tenant_id = ${tenantId} AND book_id = ${bookId} AND voucher_type = 'closing'
        AND (${from}::date IS NULL OR txn_date >= ${from}::date) AND (${to}::date IS NULL OR txn_date <= ${to}::date)
        ${atSeq === undefined ? tx`` : tx`AND seq <= ${atSeq}`}
      GROUP BY account_id`;
    return new Map(rows.map((r) => [r.account_id, BigInt(r.net)]));
  }

  /** Monthly movement per account nature (closing vouchers excluded), for trends and run-rate. */
  async monthly(tenantId: string, bookId: string, from: string, to: string) {
    const rows = await this.store.tenantTx(tenantId, (tx) => tx<{ month: string; nature: string; account_id: string; net: string }[]>`
      SELECT to_char(date_trunc('month', l.txn_date), 'YYYY-MM') AS month, a.nature, l.account_id, SUM(l.amount)::text AS net
      FROM reporting.lines l JOIN reporting.accounts a ON a.tenant_id = l.tenant_id AND a.book_id = l.book_id AND a.account_id = l.account_id
      WHERE l.tenant_id = ${tenantId} AND l.book_id = ${bookId} AND l.voucher_type <> 'closing'
        AND l.txn_date >= ${from}::date AND l.txn_date <= ${to}::date
      GROUP BY 1, 2, 3 ORDER BY 1`);
    return rows.map((r) => ({ ...r, net: BigInt(r.net) }));
  }

  /** Last date with any posting, and the projection checkpoint (for freshness checks). */
  async position(tenantId: string, bookId: string) {
    const [r] = await this.store.tenantTx(tenantId, (tx) => tx<{ last_date: string | null; seq: number | null }[]>`
      SELECT (SELECT max(txn_date)::text FROM reporting.lines WHERE tenant_id = ${tenantId} AND book_id = ${bookId}) AS last_date,
             (SELECT seq FROM reporting.checkpoints WHERE tenant_id = ${tenantId} AND book_id = ${bookId}) AS seq`);
    return { lastDate: r?.last_date ?? null, seq: r?.seq ?? 0 };
  }

  /** Books this tenant has, with the entity type inferred from the chart. */
  async books(tenantId: string) {
    return this.store.tenantTx(tenantId, (tx) => tx`
      SELECT book_id, count(*)::int AS accounts FROM reporting.accounts WHERE tenant_id = ${tenantId} GROUP BY book_id ORDER BY book_id`);
  }

  /** The chart of accounts with current balances (natural sign applied by the caller). */
  async accounts(tenantId: string, bookId: string, asOf: string | null = null, period: { from: string | null; to: string | null } = { from: null, to: null }) {
    return this.store.tenantTx(tenantId, (tx) => tx`
      SELECT a.account_id, a.name, a.nature, a.parent_id, a.taxonomy_tag,
        (CASE WHEN ${period.from}::date IS NOT NULL THEN COALESCE((
          SELECT SUM(l.amount) FROM reporting.lines l WHERE l.tenant_id = a.tenant_id AND l.book_id = a.book_id AND l.account_id = a.account_id
            AND l.txn_date >= ${period.from}::date AND l.txn_date <= ${period.to}::date AND l.voucher_type <> 'closing'
        ), 0) ELSE COALESCE((
          SELECT SUM(d.net) FROM reporting.daily d WHERE d.tenant_id = a.tenant_id AND d.book_id = a.book_id AND d.account_id = a.account_id
            AND (${asOf}::date IS NULL OR d.txn_date <= ${asOf}::date)
        ), 0) END)::text AS balance
      FROM reporting.accounts a
      WHERE a.tenant_id = ${tenantId} AND a.book_id = ${bookId}
      ORDER BY a.nature, a.account_id`);
  }

  /** Most recent journals with their lines, newest first: pick the journals first, then read only their lines. */
  /** Newest journals first (the day book); `beforeSeq` pages backwards. */
  async recentJournals(tenantId: string, bookId: string, limit = 20, beforeSeq?: number, period: { from?: string; to?: string; journalId?:string } = {}) {
    const keys = await this.store.keys(tenantId);
    return openNarrations(keys, await this.store.tenantTx(tenantId, (tx) => tx<({ journal_id: string; narration: string } & Record<string, any>)[]>`
      WITH heads AS MATERIALIZED (
        SELECT journal_id FROM reporting.lines WHERE tenant_id = ${tenantId} AND book_id = ${bookId} AND line_no = 1
          ${period.journalId ? tx`AND journal_id = ${period.journalId}` : tx``}
          ${period.from ? tx`AND txn_date >= ${period.from}::date` : tx``}
          ${period.to ? tx`AND txn_date <= ${period.to}::date` : tx``}
          ${beforeSeq !== undefined ? tx`AND seq < ${beforeSeq}` : tx``}
        ORDER BY seq DESC LIMIT ${Math.min(Math.max(limit, 1), 200)})
      SELECT l.journal_id, max(l.seq) AS seq, max(l.txn_date)::text AS txn_date, max(l.narration) AS narration,
             bool_or(l.provisional) AS provisional, max(l.reverses) AS reverses, max(l.principal) AS principal, max(l.voucher_type) AS voucher_type,
             json_agg(json_build_object('accountId', l.account_id, 'amount', l.amount::text, 'partyId', l.party_id, 'memo', l.dimensions->>'memo') ORDER BY l.line_no) AS lines
      FROM reporting.lines l JOIN heads h ON h.journal_id = l.journal_id
      WHERE l.tenant_id = ${tenantId} AND l.book_id = ${bookId}
      GROUP BY l.journal_id ORDER BY max(l.seq) DESC`));
  }

  /** The day book search (transactions page): journals matching a filter, one page per call (see daybook.ts). */
  async searchJournals(tenantId: string, bookId: string, filter: DaybookFilter, page: Parameters<typeof searchDaybook>[4] = {}) {
    await this.backfillLineFx(tenantId, bookId);
    return searchDaybook(this.store, tenantId, bookId, filter, page);
  }

  /**
   * Lines projected before reporting.lines had fx and reporting columns get them from the ledger, once per book: the book's
   * JournalPosted events are read in order and only a missing fx is written (amounts and day totals are untouched).
   */
  private readonly fxBackfilled = new Set<string>();
  async backfillLineFx(tenantId: string, bookId: string): Promise<number> {
    const key = `${tenantId}\u0000${bookId}`;
    if (this.fxBackfilled.has(key)) return 0;
    const [done] = await this.store.tenantTx(tenantId, (tx) => tx`SELECT 1 FROM reporting.daybook_backfills WHERE tenant_id = ${tenantId} AND book_id = ${bookId}`);
    if (done) { this.fxBackfilled.add(key); return 0; }
    const events = await this.store.readStream(tenantId, `${tenantId}/book/${bookId}`);
    const rows: { journal: string; line: number; fx: string | null; rep: string | null }[] = [];
    for (const e of events) {
      if (e.type !== "JournalPosted") continue;
      const d = e.data as EventData<"JournalPosted">;
      d.lines.forEach((l, k) => {
        const rep = (l as { reporting?: unknown }).reporting;
        if (l.fx || rep) rows.push({ journal: d.journalId, line: k + 1, fx: l.fx ? JSON.stringify(l.fx) : null, rep: rep ? JSON.stringify(rep) : null });
      });
    }
    const n = await this.store.tenantTx(tenantId, async (tx) => {
      let updated = 0;
      for (let i = 0; i < rows.length; i += 500) {
        const part = rows.slice(i, i + 500);
        updated += (await tx`UPDATE reporting.lines l SET fx = COALESCE(l.fx, x.fx::jsonb), reporting = COALESCE(l.reporting, x.rep::jsonb)
          FROM unnest(${part.map((r) => r.journal)}::text[], ${part.map((r) => r.line)}::int[], ${part.map((r) => r.fx)}::text[], ${part.map((r) => r.rep)}::text[]) AS x(j, n, fx, rep)
          WHERE l.tenant_id = ${tenantId} AND l.book_id = ${bookId} AND l.journal_id = x.j AND l.line_no = x.n
            AND ((l.fx IS NULL AND x.fx IS NOT NULL) OR (l.reporting IS NULL AND x.rep IS NOT NULL))`).count;
      }
      await tx`INSERT INTO reporting.daybook_backfills (tenant_id, book_id, lines) VALUES (${tenantId}, ${bookId}, ${updated}) ON CONFLICT DO NOTHING`;
      return updated;
    });
    this.fxBackfilled.add(key);
    return n;
  }

  /** Saved day book views the member can use: their own and those shared with the book. */
  async daybookViews(tenantId: string, bookId: string, principal: string): Promise<DaybookView[]> {
    return this.store.tenantTx(tenantId, (tx) => tx<DaybookView[]>`
      SELECT view_id AS "viewId", name, query, shared, owner, created_at::text AS "createdAt" FROM reporting.daybook_views
      WHERE tenant_id = ${tenantId} AND book_id = ${bookId} AND deleted_at IS NULL AND (owner = ${principal} OR shared) ORDER BY lower(name), created_at`);
  }

  /** Save a named view (its filter in URL form). A member's own view with the same name is updated in place. */
  async saveDaybookView(tenantId: string, bookId: string, principal: string, v: { name: string; query: string; shared: boolean }): Promise<DaybookView> {
    return this.store.tenantTx(tenantId, async (tx) => {
      const [same] = await tx<DaybookView[]>`
        UPDATE reporting.daybook_views SET name = ${v.name}, query = ${v.query}, shared = ${v.shared}, updated_at = now()
        WHERE tenant_id = ${tenantId} AND book_id = ${bookId} AND owner = ${principal} AND deleted_at IS NULL AND lower(name) = lower(${v.name})
        RETURNING view_id AS "viewId", name, query, shared, owner, created_at::text AS "createdAt"`;
      if (same) return same;
      const [row] = await tx<DaybookView[]>`
        INSERT INTO reporting.daybook_views (tenant_id, book_id, view_id, owner, name, query, shared)
        VALUES (${tenantId}, ${bookId}, ${uuid()}, ${principal}, ${v.name}, ${v.query}, ${v.shared})
        RETURNING view_id AS "viewId", name, query, shared, owner, created_at::text AS "createdAt"`;
      return row!;
    });
  }

  /** Delete a saved view; only its owner can. False when there was no such view of theirs. */
  async deleteDaybookView(tenantId: string, bookId: string, principal: string, viewId: string): Promise<boolean> {
    return this.store.tenantTx(tenantId, async (tx) =>
      (await tx`UPDATE reporting.daybook_views SET deleted_at = now() WHERE tenant_id = ${tenantId} AND book_id = ${bookId}
        AND view_id = ${viewId} AND owner = ${principal} AND deleted_at IS NULL`).count > 0);
  }

  /** Drill-through: the journal lines behind an account balance, in (date, seq, line) order; at most MAX_DRILL (see drillPage). */
  async drill(tenantId: string, bookId: string, accountId: string, from: string | null = null, to: string | null = null) {
    return (await this.drillPage(tenantId, bookId, accountId, from, to)).items;
  }

  /** One page of drill-through lines (default and maximum MAX_DRILL) after `after`, a previous page's `next`. */
  async drillPage(tenantId: string, bookId: string, accountId: string, from: string | null = null, to: string | null = null,
                  page: { limit?: number; after?: string; includeRunning?:boolean } = {}) {
    const limit = Math.min(Math.max(Math.trunc(page.limit ?? MAX_DRILL) || 1, 1), MAX_DRILL);
    let cur: [string, number, number] | null = null;
    if (page.after) {
      try { cur = JSON.parse(Buffer.from(page.after, "base64url").toString("utf8")); } catch { cur = null; }
      if (!Array.isArray(cur) || cur.length !== 3) throw new Error("invalid drill cursor");
    }
    const keys = await this.store.keys(tenantId);
    const rows = await this.store.tenantTx(tenantId, (tx) => tx<({ journal_id: string; narration: string } & Record<string, any>)[]>`
      WITH numbered AS (
        SELECT journal_id,seq,txn_date,amount,party_id,narration,provisional,reverses,principal,line_no,
          ${page.includeRunning ? tx`SUM(amount) OVER (ORDER BY txn_date,seq,line_no ROWS UNBOUNDED PRECEDING)::text` : tx`NULL::text`} AS running
        FROM reporting.lines WHERE tenant_id=${tenantId} AND book_id=${bookId} AND account_id=${accountId}
          AND (${to}::date IS NULL OR txn_date<=${to}::date)
          ${!page.includeRunning ? tx`AND (${from}::date IS NULL OR txn_date>=${from}::date)` : tx``}
      )
      SELECT journal_id,seq,txn_date::text,amount::text,party_id,narration,provisional,reverses,principal,line_no,running
      FROM numbered WHERE (${from}::date IS NULL OR txn_date>=${from}::date)
        ${cur ? tx`AND (txn_date,seq,line_no)>(${cur[0]}::text::date,${cur[1]}::int,${cur[2]}::int)` : tx``}
      ORDER BY txn_date,seq,line_no LIMIT ${limit+1}`);
    const pageRows = rows.slice(0, limit), last = pageRows.at(-1);
    const next = rows.length > limit && last ? Buffer.from(JSON.stringify([last.txn_date, last.seq, last.line_no])).toString("base64url") : null;
    for (const r of pageRows) if(!page.includeRunning){delete r.line_no;delete r.running;}
    return { items: openNarrations(keys, pageRows), next };
  }
}

/** One context per journal: every line of a journal carries the same narration. */
export const narrationCtx = (journalId: string) => `reporting.lines.narration|${journalId}`;

function openNarrations<T extends { journal_id: string; narration: string }>(keys: TenantKeys, rows: T[]): T[] {
  return rows.map((r) => (isToken(r.narration) ? { ...r, narration: keys.openText(r.narration, narrationCtx(r.journal_id)) } : r));
}
