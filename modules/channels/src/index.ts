/**
 * Channels module: turns raw inputs into SignalReceived + TransactionExtracted events, and keeps
 * the source original.
 *
 * Idempotency and completeness (F05):
 * - A signal is the exact upload (book + channel + bytes). Re-uploading it is a duplicate.
 * - Each source line gets a stable identity (see `lineIdentity`): account, date, direction, amount,
 *   reference, running balance and normalised narration, plus its occurrence among identical lines
 *   in the same file. Its transaction stream `<tenant>/txn/<id>` exists at most once.
 * - Imports into one book are serialised by a transaction-scoped advisory lock and existence is
 *   decided inside that transaction, so an overlapping import adds exactly the lines not already
 *   stored and reports every row as accepted, duplicate or skipped. Nothing is acknowledged that
 *   was not written.
 *
 * Source originals (F18): the uploaded bytes are stored sealed with the tenant key in
 * channels.signals, with their hash, the parser version, row count, control totals and the
 * disposition of every row; `original(signalId)` returns them for evidence. A statement whose
 * control totals do not reconcile is refused unless the caller explicitly accepts it (then it is
 * flagged in the signal and its record).
 */
import { canonical, parseAmount, sha256, type ExtractedDocument, type RawTxn } from "@kuber/contracts";
import { DENY_ALL_GUARD, tenantRlsFor, type AppendRequest, type EventStore, type Migration, type ModuleGuard } from "@kuber/eventstore";
import { DOCUMENT_CONTENT_TYPES, MAX_DOCUMENT_BYTES, type DocumentContentType } from "./documents.ts";
import { STATEMENT_PARSER, parseBankStatement, parseChat, type ControlTotals, type DeclaredTotals, type SkippedRow } from "./parsers.ts";

export { STATEMENT_PARSER, parseBankCsv, parseBankStatement, parseChat, parseDate, readCsv } from "./parsers.ts";
export type { ControlTotals, DeclaredTotals, ParsedStatement, SkippedRow } from "./parsers.ts";
export { DOCUMENT_CONTENT_TYPES, MAX_DOCUMENT_BYTES, isDocumentContentType } from "./documents.ts";
export type { DocumentContentType } from "./documents.ts";
export * from "./document-validate.ts";
export * from "./mail-alerts.ts";
import type { PaymentAlert } from "./mail-alerts.ts";

export const CHANNELS_MIGRATIONS: Migration[] = [{
  id: "channels-001-signals",
  sql: `
CREATE SCHEMA IF NOT EXISTS channels;
-- One row per accepted upload. original and detail are sealed with the tenant key; the hash is of
-- the plaintext bytes, so a retrieved original can be proven to be the one that was ingested.
CREATE TABLE channels.signals (
  tenant_id TEXT NOT NULL, signal_id TEXT NOT NULL, book_id TEXT NOT NULL, channel TEXT NOT NULL,
  content_hash TEXT NOT NULL, byte_length INTEGER NOT NULL, parser TEXT NOT NULL,
  row_count INTEGER NOT NULL, accepted INTEGER NOT NULL, duplicates INTEGER NOT NULL, skipped INTEGER NOT NULL,
  control_status TEXT NOT NULL CHECK (control_status IN ('reconciled','unverifiable','mismatch','not_applicable')),
  original TEXT NOT NULL, detail TEXT NOT NULL,
  uploaded_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, signal_id));
` + tenantRlsFor("channels"),
}, {
  id: "channels-002-documents",
  // Document understanding (design 13.10): one row per scanned bill, invoice, GRN or tax document.
  // original is the sealed base64 bytes (image or PDF) — kept, not hashed-only, because review
  // shows it beside the extracted fields (unlike modules/close's hash-only evidence convention).
  sql: `
CREATE TABLE channels.documents (
  tenant_id TEXT NOT NULL, doc_id TEXT NOT NULL, book_id TEXT NOT NULL,
  content_hash TEXT NOT NULL, content_type TEXT NOT NULL, byte_length INTEGER NOT NULL, filename TEXT,
  original TEXT NOT NULL, uploaded_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, doc_id));
CREATE UNIQUE INDEX documents_dedupe ON channels.documents (tenant_id, book_id, content_hash);
DO $$
BEGIN
  ALTER TABLE channels.documents ENABLE ROW LEVEL SECURITY;
  ALTER TABLE channels.documents FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON channels.documents USING (tenant_id = current_setting('kuber.tenant', true)) WITH CHECK (tenant_id = current_setting('kuber.tenant', true));
  CREATE POLICY system_scope ON channels.documents TO kuber_system_scope USING (true) WITH CHECK (true);
END $$;`,
}];

/** Originals are immutable for the application: only key rotation (owner role) rewrites them. */
export const MAILBOX_STATE_MIGRATION: Migration = {
  id: "channels-003-mailbox-state",
  // The approved mailbox connector's cursor and last outcome (never message text): the folder's
  // UIDVALIDITY and the highest UID read, so each poll reads only newer mail.
  sql: `
CREATE TABLE channels.mailbox_state (
  tenant_id TEXT NOT NULL PRIMARY KEY, mailbox_key TEXT NOT NULL, uid_validity TEXT, last_uid BIGINT NOT NULL DEFAULT 0,
  last_run_at TIMESTAMPTZ, last_ok BOOLEAN, last_detail TEXT,
  captured INTEGER NOT NULL DEFAULT 0, skipped INTEGER NOT NULL DEFAULT 0, duplicates INTEGER NOT NULL DEFAULT 0, total_captured INTEGER NOT NULL DEFAULT 0);
DO $$
BEGIN
  ALTER TABLE channels.mailbox_state ENABLE ROW LEVEL SECURITY;
  ALTER TABLE channels.mailbox_state FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON channels.mailbox_state USING (tenant_id = current_setting('kuber.tenant', true)) WITH CHECK (tenant_id = current_setting('kuber.tenant', true));
  CREATE POLICY system_scope ON channels.mailbox_state TO kuber_system_scope USING (true) WITH CHECK (true);
END $$;`,
};
CHANNELS_MIGRATIONS.push(MAILBOX_STATE_MIGRATION);

export const channelsGrants = (role: string) => `REVOKE UPDATE, DELETE ON channels.signals FROM ${role}; REVOKE UPDATE, DELETE ON channels.documents FROM ${role};`;

export const signalOriginalCtx = (signalId: string) => `channels.signals.original|${signalId}`;
export const signalDetailCtx = (signalId: string) => `channels.signals.detail|${signalId}`;
export const documentOriginalCtx = (docId: string) => `channels.documents.original|${docId}`;

export class IngestionError extends Error {
  constructor(public code: string, message: string, public detail?: unknown) { super(message); }
}

export interface RowDisposition { row: number; disposition: "accepted" | "duplicate" | "skipped"; txnId?: string; reason?: string }

export interface SubmitResult {
  signalId: string;
  /** The same upload was already ingested: nothing new was written. */
  duplicate: boolean;
  /** Source rows (for a statement: data rows of the file). rows = accepted + duplicates + skipped. */
  rows: number;
  accepted: number;
  /** Rows whose transaction was already stored by an earlier (possibly overlapping) upload. */
  duplicates: number;
  /** Rows that are not transactions (no amount, or ambiguous), with reasons in `dispositions`. */
  skipped: number;
  txnIds: string[];
  controls?: ControlTotals;
  dispositions: RowDisposition[];
  warnings: string[];
}

export interface StatementOptions {
  instrument?: string;
  /** Totals printed on the statement (or entered by the uploader); each one given must agree. */
  declared?: DeclaredTotals;
  /** Accept a file whose control totals do not reconcile; it is flagged, not refused. */
  allowUnreconciled?: boolean;
}

interface Keyed { t: RawTxn; txnId: string; stream: string; row: number }

/** Normalised narration: case, spacing and punctuation differences between downloads do not matter. */
const normNarration = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
/** Placeholder references ("0000000", "-", "NA") identify nothing. */
const normRef = (s: string | undefined) => {
  const r = (s ?? "").trim().toLowerCase();
  return !r || /^[0\s-]*$/.test(r) || ["na", "n/a", "nil", "none"].includes(r) ? null : r;
};

/**
 * Stable identity of one bank line. With a running balance two otherwise identical lines always
 * differ; without one, identical lines are told apart only by their occurrence within the file.
 */
export function lineIdentity(bookId: string, t: RawTxn): string {
  return canonical({ v: 2, bookId, instrument: t.instrument, txnDate: t.txnDate, direction: t.direction, amount: t.amount,
    reference: normRef(t.reference), balance: t.balance ?? null, narration: normNarration(t.narration) });
}

/** The identity used before v2 (occurrence per file, narration only lower-cased): still checked so old imports are not duplicated. */
function legacyIdentity(bookId: string, t: RawTxn): string {
  return canonical({ bookId, instrument: t.instrument, txnDate: t.txnDate, amount: t.amount, direction: t.direction,
    narration: t.narration.toLowerCase(), reference: t.reference ?? null });
}

export class Channels {
  /** `guard`: every submission is authorized for `capture` in its book (F02, in depth); without one, nothing is accepted. */
  constructor(private store: EventStore, private guard: ModuleGuard = DENY_ALL_GUARD) {}

  /**
   * Submit a bank statement CSV. The fifth argument is the instrument account (default BANK) or options.
   * Throws IngestionError("control_totals") when the file's own figures do not add up.
   */
  async submitStatement(tenantId: string, bookId: string, csv: string, principal: string, opts: string | StatementOptions = "BANK") {
    await this.guard.permit(tenantId, principal, "capture", { book: bookId });
    const o: StatementOptions = typeof opts === "string" ? { instrument: opts } : opts;
    const parsed = parseBankStatement(csv, o.instrument ?? "BANK", o.declared ?? {});
    if (parsed.controls.status === "mismatch" && !o.allowUnreconciled) {
      throw new IngestionError("control_totals", `statement does not reconcile: ${parsed.controls.problems.join("; ")}`, parsed.controls);
    }
    const warnings: string[] = [];
    if (!parsed.hasBalance) warnings.push("no running balance column: identical lines on the same day in different files cannot be told apart");
    if (parsed.controls.status === "mismatch") warnings.push("control totals do not reconcile; accepted as flagged");
    return this.submit(tenantId, bookId, "statement_csv", "authoritative", csv, parsed.txns, principal,
      { rows: parsed.rows, skipped: parsed.skipped, controls: parsed.controls, parser: STATEMENT_PARSER, warnings });
  }

  /** Returns null when the text is not a transaction the rule parser understands. */
  async submitChat(tenantId: string, bookId: string, text: string, principal: string, on: string) {
    await this.guard.permit(tenantId, principal, "capture", { book: bookId });
    const t = parseChat(text, on);
    if (!t) return null;
    return this.submit(tenantId, bookId, "chat", "user", `${on}|${principal}|${text}`, [{ ...t, sourceRow: 1 }], principal, { parser: "chat-rules/1" });
  }

  /**
   * A user-approved message/notification capture. Unlike chat (which is an explicit user assertion),
   * this is marked provisional so a matching authoritative bank statement can confirm it later.
   * iOS and mailbox/notification adapters call this after the user has explicitly shared the text;
   * Q-Kuber never reads an SMS inbox in the background.
   */
  async submitMessage(tenantId: string, bookId: string, channel: "sms" | "email" | "notification",
                      text: string, principal: string, on: string) {
    await this.guard.permit(tenantId, principal, "capture", { book: bookId });
    const t = parseChat(text, on);
    if (!t) return null;
    return this.submit(tenantId, bookId, channel, "provisional", `${on}|${text}`, [{ ...t, sourceRow: 1 }], principal,
      { parser: `${channel}-rules/1` });
  }

  /**
   * A bank or UPI alert read by the approved mailbox connector (the administrator approved the mailbox
   * and its senders; this principal is that administrator). Provisional like every message capture, so
   * a bank statement confirms it. `ref` is the email's Message-ID: the same email read twice is one
   * signal, and two alerts with the same words on one day (two ₹50 payments) stay two.
   */
  async submitMailAlert(tenantId: string, bookId: string, alert: PaymentAlert, principal: string, on: string, ref: string) {
    await this.guard.permit(tenantId, principal, "capture", { book: bookId });
    const amount = parseAmount(alert.amount);
    if (amount <= 0n) return null;
    return this.submit(tenantId, bookId, "email", "provisional", `${on}|${ref}|${alert.sentence}`,
      [{ txnDate: on, amount: amount.toString(), direction: alert.direction, narration: alert.sentence, instrument: "BANK",
         ...(alert.counterparty ? { counterpartyHint: alert.counterparty } : {}), sourceRow: 1 }], principal, { parser: "email-alert/1" });
  }

  /** Adapters for SMS, email, notifications and AA call this with already-extracted transactions. */
  async submitRaw(tenantId: string, bookId: string, channel: string, trust: "authoritative" | "provisional" | "user",
                  content: string, txns: RawTxn[], principal: string) {
    await this.guard.permit(tenantId, principal, "capture", { book: bookId });
    return this.submit(tenantId, bookId, channel, trust, content, txns.map((t, i) => ({ ...t, sourceRow: t.sourceRow ?? i + 1 })), principal, { parser: `${channel}/adapter` });
  }

  /**
   * Submit a scanned document (bill, invoice, GRN, credit/debit note, tax document): seal the
   * original and emit DocumentReceived. Extraction (a separate, model-backed step) reacts to it.
   * Same-content re-upload to the same book is a duplicate (content hash, not a line identity —
   * a document is not a list of transactions).
   */
  async submitDocument(tenantId: string, bookId: string, bytes: Buffer, contentType: DocumentContentType, principal: string, filename?: string, transcription?: ExtractedDocument) {
    await this.guard.permit(tenantId, principal, "capture", { book: bookId });
    if (bytes.byteLength === 0) throw new IngestionError("empty_document", "the file has no content");
    if (bytes.byteLength > MAX_DOCUMENT_BYTES) throw new IngestionError("document_too_large", `document is ${bytes.byteLength} bytes; the limit is ${MAX_DOCUMENT_BYTES}`);
    const b64 = bytes.toString("base64");
    const contentHash = sha256(b64);
    const docId = sha256(`${bookId}|${contentHash}`).slice(0, 32);
    const stream = `${tenantId}/document/${docId}`;
    const keys = await this.store.keys(tenantId);
    return this.store.tenantTx(tenantId, async (tx) => {
      const inserted = await tx`INSERT INTO channels.documents (tenant_id, doc_id, book_id, content_hash, content_type, byte_length, filename, original, uploaded_by)
               VALUES (${tenantId}, ${docId}, ${bookId}, ${contentHash}, ${contentType}, ${bytes.byteLength}, ${filename ?? null},
                 ${keys.seal(b64, documentOriginalCtx(docId))}, ${principal})
               ON CONFLICT DO NOTHING RETURNING doc_id`;
      if (!inserted.length) {
        const [existing] = await tx`SELECT doc_id FROM channels.documents
          WHERE tenant_id = ${tenantId} AND book_id = ${bookId} AND content_hash = ${contentHash}`;
        if (!existing) throw new IngestionError("document_id_conflict", "Document identifier conflicts with a different original");
        return { docId: String(existing.doc_id), duplicate: true };
      }
      await this.store.append("channels", tenantId, { streamId: stream, expected: "no_stream",
        events: [{ type: "DocumentReceived", data: { docId, bookId, contentHash, contentType, byteLength: bytes.byteLength, ...(transcription ? { transcription } : {}), ...(filename ? { filename } : {}) } }] },
        { principal }, tx);
      return { docId, duplicate: false };
    });
  }

  /** The retained original of a document (base64 bytes plus its content type), for extraction and for review to show beside the extracted fields. */
  async documentOriginal(tenantId: string, docId: string) {
    const keys = await this.store.keys(tenantId);
    const [r] = await this.store.tenantTx(tenantId, (tx) => tx<{ book_id: string; content_hash: string; content_type: string; byte_length: number; filename: string | null; original: string }[]>`
      SELECT book_id, content_hash, content_type, byte_length, filename, original FROM channels.documents WHERE tenant_id = ${tenantId} AND doc_id = ${docId}`);
    if (!r) return null;
    const base64 = keys.openText(r.original, documentOriginalCtx(docId));
    return { docId, bookId: r.book_id, contentHash: r.content_hash, verified: sha256(base64) === r.content_hash,
      contentType: r.content_type as DocumentContentType, byteLength: r.byte_length, filename: r.filename ?? undefined, base64 };
  }

  /** The retained original of a signal, opened, with its hash re-verified. */
  async original(tenantId: string, signalId: string) {
    const keys = await this.store.keys(tenantId);
    const [r] = await this.store.tenantTx(tenantId, (tx) => tx<SignalRow[]>`
      SELECT signal_id, book_id, channel, content_hash, byte_length, parser, row_count, accepted, duplicates, skipped, control_status,
             original, detail, uploaded_by, created_at FROM channels.signals WHERE tenant_id = ${tenantId} AND signal_id = ${signalId}`);
    if (!r) return null;
    const content = keys.openText(r.original, signalOriginalCtx(signalId));
    const detail = keys.openJson<{ controls?: ControlTotals; dispositions: RowDisposition[]; warnings: string[] }>(r.detail, signalDetailCtx(signalId));
    return {
      signalId, bookId: r.book_id, channel: r.channel, contentHash: r.content_hash, verified: sha256(content) === r.content_hash,
      byteLength: r.byte_length, parser: r.parser, rows: r.row_count, accepted: r.accepted, duplicates: r.duplicates, skipped: r.skipped,
      controlStatus: r.control_status, uploadedBy: r.uploaded_by, createdAt: r.created_at.toISOString(), content, ...detail,
    };
  }

  private async submit(tenantId: string, bookId: string, channel: string, trust: "authoritative" | "provisional" | "user",
                       content: string, txns: RawTxn[], principal: string,
                       src: { rows?: number; skipped?: SkippedRow[]; controls?: ControlTotals; parser: string; warnings?: string[] }): Promise<SubmitResult> {
    const signalId = sha256(`${bookId}|${channel}|${content}`).slice(0, 32);
    const signalStream = `${tenantId}/signal/${signalId}`;
    const originalHash = sha256(content);
    const skipped = src.skipped ?? [];
    const rows = src.rows ?? txns.length;

    // identity per line; identical lines inside one file are told apart by occurrence
    const seen = new Map<string, number>(), seenLegacy = new Map<string, number>();
    const keyed: (Keyed & { legacy: string })[] = txns.map((t, i) => {
      const base = lineIdentity(bookId, t);
      const n = (seen.get(base) ?? 0) + 1; seen.set(base, n);
      const lb = legacyIdentity(bookId, t);
      const ln = (seenLegacy.get(lb) ?? 0) + 1; seenLegacy.set(lb, ln);
      const txnId = sha256(`${base}|${n}`).slice(0, 32);
      return { t, txnId, stream: `${tenantId}/txn/${txnId}`, row: t.sourceRow ?? i + 1, legacy: `${tenantId}/txn/${sha256(`${lb}|${ln}`).slice(0, 32)}` };
    });
    const keys = await this.store.keys(tenantId);

    return this.store.tenantTx(tenantId, async (tx) => {
      // One import per book at a time; existence is decided after the lock, so it sees every committed import.
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}/ingest/${bookId}`}, 0))`;
      const candidates = [signalStream, ...keyed.flatMap((k) => [k.stream, k.legacy])];
      const existing = new Set((await tx<{ stream_id: string }[]>`
        SELECT DISTINCT stream_id FROM es.events WHERE stream_id IN ${tx(candidates)}`).map((r) => r.stream_id));
      const skippedDisp: RowDisposition[] = skipped.map((s) => ({ row: s.row, disposition: "skipped", reason: s.reason }));
      if (existing.has(signalStream)) {
        return { signalId, duplicate: true, rows, accepted: 0, duplicates: keyed.length, skipped: skipped.length, txnIds: [],
          controls: src.controls, warnings: src.warnings ?? [],
          dispositions: sortRows([...keyed.map((k): RowDisposition => ({ row: k.row, disposition: "duplicate", txnId: k.txnId })), ...skippedDisp]) };
      }
      const fresh = keyed.filter((k) => !existing.has(k.stream) && !existing.has(k.legacy));
      const freshIds = new Set(fresh.map((k) => k.txnId));
      const dispositions = sortRows([
        ...keyed.map((k): RowDisposition => ({ row: k.row, disposition: freshIds.has(k.txnId) ? "accepted" : "duplicate", txnId: k.txnId })),
        ...skippedDisp]);
      const result: SubmitResult = { signalId, duplicate: false, rows, accepted: fresh.length, duplicates: keyed.length - fresh.length,
        skipped: skipped.length, txnIds: fresh.map((k) => k.txnId), controls: src.controls, dispositions, warnings: src.warnings ?? [] };
      if (result.accepted + result.duplicates + result.skipped !== rows) throw new Error(`row dispositions do not add up for signal ${signalId}`);

      await tx`INSERT INTO channels.signals (tenant_id, signal_id, book_id, channel, content_hash, byte_length, parser, row_count,
                 accepted, duplicates, skipped, control_status, original, detail, uploaded_by)
               VALUES (${tenantId}, ${signalId}, ${bookId}, ${channel}, ${originalHash}, ${Buffer.byteLength(content, "utf8")}, ${src.parser}, ${rows},
                 ${result.accepted}, ${result.duplicates}, ${result.skipped}, ${src.controls?.status ?? "not_applicable"},
                 ${keys.seal(content, signalOriginalCtx(signalId))},
                 ${keys.sealJson({ controls: src.controls, dispositions, warnings: result.warnings }, signalDetailCtx(signalId))}, ${principal})`;
      const reqs: AppendRequest[] = [
        { streamId: signalStream, expected: "no_stream",
          events: [{ type: "SignalReceived", data: { signalId, bookId, channel, trust, contentHash: sha256(`${bookId}|${channel}|${content}`), lines: txns.length,
            rows, accepted: result.accepted, duplicates: result.duplicates, skipped: result.skipped, originalHash, parser: src.parser,
            ...(src.controls ? { controls: src.controls } : {}) } }] },
        ...fresh.map((k) => ({ streamId: k.stream, expected: "no_stream" as const,
          events: [{ type: "TransactionExtracted" as const, data: { txnId: k.txnId, signalId, bookId, trust, channel, txn: k.t } }] })),
      ];
      await this.store.append("channels", tenantId, reqs, { principal }, tx);
      return result;
    });
  }
}

const sortRows = (d: RowDisposition[]) => d.sort((a, b) => a.row - b.row);

interface SignalRow {
  signal_id: string; book_id: string; channel: string; content_hash: string; byte_length: number; parser: string; row_count: number;
  accepted: number; duplicates: number; skipped: number; control_status: string; original: string; detail: string; uploaded_by: string; created_at: Date;
}
