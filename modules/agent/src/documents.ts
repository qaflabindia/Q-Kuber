/**
 * Document drafts (design 13.10): a raw document is extracted into a staged voucher proposal. A document
 * draft is a *different* shape from a statement-line draft (agent.drafts): it has no single
 * `accountId` to swap, it has N lines, and its control-account line has no party until a person
 * picks one at approval (documents are photographs; matching a printed name to a real party master
 * record automatically is a fraud surface this pass deliberately does not build — see the plan).
 * Kept as its own table and its own queue rather than forced into agent.drafts' single-account model.
 *
 * Queueing always lands at `autonomy: L1` (POL-507): every extracted document is reviewed
 * by a person. Raising specific paths past L1 is a later, separate policy change.
 */
import type { TransactionSql } from "postgres";
import { paise, stableId, toWire, type DocumentValidation, type ExtractedDocument, type Line } from "@kuber/contracts";
import type { EventStore, Migration, ModuleGuard } from "@kuber/eventstore";
import { isToken, type TenantKeys } from "@kuber/crypto";
import { AgentError } from "./errors.ts";

/** Sealed columns (F18): the vendor name, GSTIN and line-item text a document's proposal and extraction carry, same discipline as agent.drafts.proposal. Registered in apps/core/src/keys-admin.ts SEALED_COLUMNS. */
export const documentDraftProposalCtx = (draftId: string) => `agent.document_drafts.proposal|${draftId}`;
export const documentDraftExtractionCtx = (draftId: string) => `agent.document_drafts.extraction|${draftId}`;

/** An extraction backend for one document (implemented in apps/core with Claude's vision input; see document-extractor.ts there). Never throws for an expected failure — returns null so the pipeline routes to manual review instead of stalling. */
export interface DocumentExtractor { extract(input: { base64: string; contentType: string }): Promise<{ extraction: ExtractedDocument; modelVersion: string } | null> }

export const DOC_INGEST_EVENT = "EVT-DOC-INGESTED";
/** Raw document types that can produce a reviewable voucher draft. GRNs and tax certificates remain evidence-only. */
export const DRAFTABLE_DOCUMENT_TYPES = [
  "purchase_bill", "sales_invoice", "income_receipt", "expense_bill", "receipt", "payment",
  "bank_challan", "remittance_challan", "cheque", "purchase_return", "sales_return",
] as const;
/** The chart-of-accounts ids this pass assumes (the G0 seeded chart; see modules/ops's voucher templates for the same assumption). */
const PAYABLES_ACCOUNT = "CREDITORS", GST_INPUT_ACCOUNT = "GSTIN";

export const DOCUMENT_MIGRATIONS: Migration[] = [{
  id: "agent-doc-001-document-drafts",
  sql: `
CREATE TABLE agent.document_drafts (
  tenant_id TEXT NOT NULL, draft_id TEXT NOT NULL, doc_id TEXT NOT NULL, book_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','approved','rejected')),
  proposal JSONB NOT NULL, extraction JSONB NOT NULL, checks JSONB NOT NULL, overall_confidence REAL NOT NULL,
  request_id TEXT, journal_id TEXT, resolved_by TEXT, resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, draft_id), UNIQUE (tenant_id, doc_id));
DO $$
BEGIN
  ALTER TABLE agent.document_drafts ENABLE ROW LEVEL SECURITY;
  ALTER TABLE agent.document_drafts FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON agent.document_drafts USING (tenant_id = current_setting('kuber.tenant', true)) WITH CHECK (tenant_id = current_setting('kuber.tenant', true));
  CREATE POLICY system_scope ON agent.document_drafts TO kuber_system_scope USING (true) WITH CHECK (true);
END $$;`,
}];

/** Line dimensions the GL reads on party lines (modules/gl BILL_DIM, DOC_DIM): a settlement's bill, and the party's own document number. */
const BILL_REF = "bill", DOC_REF = "doc";
export interface DocumentProposal { txnDate: string; narration: string; voucherType: string; lines: Line[]; reference?: string }
export interface DocumentDraftRow {
  draftId: string; docId: string; bookId: string; status: "queued" | "approved" | "rejected";
  proposal: DocumentProposal; extraction: ExtractedDocument; checks: DocumentValidation[]; overallConfidence: number;
}

/**
 * Legacy purchase-only helper retained for callers and tests. New ingestion uses
 * `documentVoucherLines`, which handles all supported raw document classes.
 */
export function purchaseBillLines(x: ExtractedDocument, classifiedAccountId: string, bookAccounts: Set<string>): Line[] | null {
  if (!bookAccounts.has(PAYABLES_ACCOUNT) || !bookAccounts.has(classifiedAccountId)) return null;
  const tax = paise(x.igst ?? "0") + paise(x.cgst ?? "0") + paise(x.sgst ?? "0");
  const taxable = x.taxableValue !== undefined ? paise(x.taxableValue) : paise(x.total) - tax;
  const total = paise(x.total);
  const lines: Line[] = [{ accountId: classifiedAccountId, amount: toWire(taxable), dimensions: {} }];
  if (tax > 0n) {
    if (!bookAccounts.has(GST_INPUT_ACCOUNT)) return null;
    lines.push({ accountId: GST_INPUT_ACCOUNT, amount: toWire(tax), dimensions: {} });
  }
  lines.push({ accountId: PAYABLES_ACCOUNT, amount: toWire(-total), dimensions: {} });
  return lines;
}

const CONTROL_ACCOUNTS = new Set(["DEBTORS", "CREDITORS", "BANK", "CASH", "SUSPENSE"]);
const firstAccount = (bookAccounts: Set<string>, candidates: string[]) => candidates.find((id) => bookAccounts.has(id)) ?? null;
const taxTotal = (x: ExtractedDocument) => paise(x.igst ?? "0") + paise(x.cgst ?? "0") + paise(x.sgst ?? "0");
const taxableTotal = (x: ExtractedDocument) => x.taxableValue !== undefined ? paise(x.taxableValue) : paise(x.total) - taxTotal(x);
const instrument = (x: ExtractedDocument, bookAccounts: Set<string>) => {
  if (x.instrumentAccount && bookAccounts.has(x.instrumentAccount)) return x.instrumentAccount;
  return /cash/i.test(`${x.paymentMethod ?? ""} ${x.instrumentAccount ?? ""}`) ? firstAccount(bookAccounts, ["CASH", "BANK"]) : firstAccount(bookAccounts, ["BANK", "CASH"]);
};
const incomeAccount = (classified: string, bookAccounts: Set<string>) =>
  !CONTROL_ACCOUNTS.has(classified) && classified !== "SUSPENSE" && bookAccounts.has(classified)
    ? classified : firstAccount(bookAccounts, ["SALES", "FEES", "OTHINC", "INCOME", "REVENUE"]);

/**
 * Build exact journal lines for an extracted raw document. The LLM chooses document fields and
 * the classifier suggests the business account; this function chooses only known chart accounts
 * and signs the lines deterministically. A missing account or ambiguous direction returns null so
 * the existing review gate shows the document instead of guessing a posting.
 */
export function documentVoucherLines(x: ExtractedDocument, classifiedAccountId: string, bookAccounts: Set<string>): { voucherType: string; lines: Line[] } | null {
  const tax = taxTotal(x), taxable = taxableTotal(x), total = paise(x.total);
  const expense = classifiedAccountId && classifiedAccountId !== "SUSPENSE" ? classifiedAccountId : null;
  const payable = firstAccount(bookAccounts, ["CREDITORS"]);
  const receivable = firstAccount(bookAccounts, ["DEBTORS"]);
  const bank = instrument(x, bookAccounts);
  const revenue = incomeAccount(classifiedAccountId, bookAccounts);
  const gstInput = tax > 0n ? firstAccount(bookAccounts, ["GSTIN"]) : null;
  const gstOutput = tax > 0n ? firstAccount(bookAccounts, ["GSTOUT"]) : null;

  switch (x.documentType) {
    case "purchase_bill":
    case "expense_bill":
      if (!expense || !payable || (tax > 0n && !gstInput)) return null;
      return { voucherType: x.documentType === "purchase_bill" ? "purchase" : "expense",
        lines: [{ accountId: expense, amount: toWire(taxable), dimensions: {} }, ...(tax ? [{ accountId: gstInput!, amount: toWire(tax), dimensions: {} }] : []), { accountId: payable, amount: toWire(-total), dimensions: {} }] };
    case "sales_invoice":
      if (!revenue || !receivable || (tax > 0n && !gstOutput)) return null;
      return { voucherType: "sales", lines: [{ accountId: receivable, amount: toWire(total), dimensions: {} }, { accountId: revenue, amount: toWire(-taxable), dimensions: {} }, ...(tax ? [{ accountId: gstOutput!, amount: toWire(-tax), dimensions: {} }] : [])] };
    case "income_receipt":
      if (!bank || !revenue) return null;
      return { voucherType: "receipt", lines: [{ accountId: bank, amount: toWire(total), dimensions: {} }, { accountId: revenue, amount: toWire(-total), dimensions: {} }] };
    case "receipt":
      if (!bank || !receivable || x.direction !== "in") return null;
      return { voucherType: "receipt", lines: [{ accountId: bank, amount: toWire(total), dimensions: {} }, { accountId: receivable, amount: toWire(-total), dimensions: {} }] };
    case "payment":
      if (!bank || x.direction !== "out") return null;
      if (payable) return { voucherType: "payment", lines: [{ accountId: payable, amount: toWire(total), dimensions: {} }, { accountId: bank, amount: toWire(-total), dimensions: {} }] };
      if (expense) return { voucherType: "payment", lines: [{ accountId: expense, amount: toWire(total), dimensions: {} }, { accountId: bank, amount: toWire(-total), dimensions: {} }] };
      return null;
    case "bank_challan":
    case "remittance_challan": {
      if (!bank || x.direction !== "out") return null;
      const liability = x.documentType === "bank_challan"
        ? firstAccount(bookAccounts, ["GSTOUT", "GSTPAY", "TAXPAY"])
        : firstAccount(bookAccounts, ["TDSOUT", "TDS", "TDS_PAYABLE", "TAXPAY"]);
      return liability ? { voucherType: "payment", lines: [{ accountId: liability, amount: toWire(total), dimensions: {} }, { accountId: bank, amount: toWire(-total), dimensions: {} }] } : null;
    }
    case "cheque": {
      if (!bank || !x.direction) return null;
      if (x.direction === "in" && receivable) return { voucherType: "receipt", lines: [{ accountId: bank, amount: toWire(total), dimensions: {} }, { accountId: receivable, amount: toWire(-total), dimensions: {} }] };
      if (x.direction === "out" && payable) return { voucherType: "payment", lines: [{ accountId: payable, amount: toWire(total), dimensions: {} }, { accountId: bank, amount: toWire(-total), dimensions: {} }] };
      if (x.direction === "out" && expense) return { voucherType: "payment", lines: [{ accountId: expense, amount: toWire(total), dimensions: {} }, { accountId: bank, amount: toWire(-total), dimensions: {} }] };
      return null;
    }
    case "purchase_return":
      if (!payable || !expense || (tax > 0n && !gstInput)) return null;
      return { voucherType: "purchase_return", lines: [{ accountId: payable, amount: toWire(total), dimensions: {} }, { accountId: expense, amount: toWire(-taxable), dimensions: {} }, ...(tax ? [{ accountId: gstInput!, amount: toWire(-tax), dimensions: {} }] : [])] };
    case "sales_return":
      if (!receivable || !revenue || (tax > 0n && !gstOutput)) return null;
      return { voucherType: "sales_return", lines: [{ accountId: revenue, amount: toWire(taxable), dimensions: {} }, ...(tax ? [{ accountId: gstOutput!, amount: toWire(tax), dimensions: {} }] : []), { accountId: receivable, amount: toWire(-total), dimensions: {} }] };
    default:
      return null;
  }
}

function openSealed<T>(keys: TenantKeys, v: unknown, ctx: string): T {
  const c = (v as { $c?: unknown } | null)?.$c;
  return (isToken(c) ? keys.openJson(c, ctx) : v) as T;
}

export class DocumentDrafts {
  constructor(private store: EventStore, private guard: ModuleGuard, private clock: () => string) {}

  /**
   * Queue a draft from an extraction — always, even when `lines` is null (not draftable in this
   * build, or the book is missing an account it needs): `checks` already carries why, and review
   * shows it with an empty journal preview rather than silently dropping the document (design
   * 13.10's "route to review", not "discard on anything short of perfect").
   */
  async queue(tx: TransactionSql, tenantId: string, docId: string, bookId: string, x: ExtractedDocument, checks: DocumentValidation[],
             overallConfidence: number, voucherType: string, lines: Line[] | null, keys: TenantKeys): Promise<{ draftId: string }> {
    const draftId = stableId("doc-draft", `${tenantId}/${docId}`);
    const proposal: DocumentProposal = { txnDate: x.docDate ?? this.clock(), narration: `${x.vendor?.name ?? "Unknown vendor"}: ${x.docNumber ?? "no document number"}`,
      voucherType, lines: lines ?? [], ...(x.docNumber ? { reference: x.docNumber } : {}) };
    await tx`INSERT INTO agent.document_drafts (tenant_id, draft_id, doc_id, book_id, status, proposal, extraction, checks, overall_confidence)
             VALUES (${tenantId}, ${draftId}, ${docId}, ${bookId}, 'queued',
                     ${tx.json({ $c: keys.sealJson(proposal, documentDraftProposalCtx(draftId)) } as never)},
                     ${tx.json({ $c: keys.sealJson(x, documentDraftExtractionCtx(draftId)) } as never)},
                     ${tx.json(checks as never)}, ${overallConfidence}) ON CONFLICT (tenant_id, doc_id) DO NOTHING`;
    return { draftId };
  }

  async list(tenantId: string, bookId?: string): Promise<DocumentDraftRow[]> {
    const keys = await this.store.keys(tenantId);
    const rows = await this.store.tenantTx(tenantId, (tx) => tx<{ draft_id: string; doc_id: string; book_id: string; status: string; proposal: unknown;
      extraction: unknown; checks: DocumentValidation[]; overall_confidence: number }[]>`
      SELECT draft_id, doc_id, book_id, status, proposal, extraction, checks, overall_confidence FROM agent.document_drafts
      WHERE tenant_id = ${tenantId} AND status = 'queued' ${bookId ? tx`AND book_id = ${bookId}` : tx``} ORDER BY created_at`);
    return rows.map((r) => ({ draftId: r.draft_id, docId: r.doc_id, bookId: r.book_id, status: r.status as "queued",
      proposal: openSealed<DocumentProposal>(keys, r.proposal, documentDraftProposalCtx(r.draft_id)),
      extraction: openSealed<ExtractedDocument>(keys, r.extraction, documentDraftExtractionCtx(r.draft_id)),
      checks: r.checks, overallConfidence: r.overall_confidence }));
  }

  /**
   * Approve: `partyByLine` assigns a party (from the real party master, chosen by the person — see
   * the plan) to control-account lines that need one; missing one is refused, the same rule a
   * manual voucher follows. Emits PostingRequested exactly as a statement-line draft's approval
   * does, so everything downstream (the GL, review's existing gl_rejection handling) is unchanged.
   */
  async approve(tenantId: string, draftId: string, principal: string, partyByLine: Record<number, string>,
               deps: { controlAccounts: (bookId: string, tx: TransactionSql) => Promise<Set<string>>; paymentHolds?: (partyIds: string[], tx: TransactionSql) => Promise<{ partyId: string; status: string }[]> }) {
    return this.store.tenantTx(tenantId, async (tx) => {
      const [row] = await tx<{ doc_id: string; book_id: string; status: string; proposal: unknown; checks: DocumentValidation[] }[]>`
        SELECT doc_id, book_id, status, proposal, checks FROM agent.document_drafts WHERE tenant_id = ${tenantId} AND draft_id = ${draftId} FOR UPDATE`;
      if (!row) throw new AgentError("not_found", `no document draft ${draftId}`);
      await this.guard.permit(tenantId, principal, "draft.decide", { book: row.book_id }, tx);
      if (row.status !== "queued") throw new AgentError("not_open", `document draft ${draftId} is ${row.status}`);
      const failed = row.checks.filter(check => check.blocking && !check.ok);
      if (failed.length) throw new AgentError("document_blocked", failed.map(check => check.label).join(", "));
      const keys = await this.store.keys(tenantId);
      const proposal = openSealed<DocumentProposal>(keys, row.proposal, documentDraftProposalCtx(draftId));
      const control = await deps.controlAccounts(row.book_id, tx);
      // FIN-AP-01: the document's own number goes on the party line it raises, so the ledger refuses the same bill
      // arriving a second time (by email and by upload) as a second liability.
      const lines = proposal.lines.map((l, i) => {
        const partyId = partyByLine[i];
        if (control.has(l.accountId) && !partyId) throw new AgentError("control_needs_party", `line ${i + 1} (${l.accountId}) needs a party`);
        const doc = control.has(l.accountId) && proposal.reference && !l.dimensions?.[BILL_REF] && !l.dimensions?.[DOC_REF]
          ? { dimensions: { ...(l.dimensions ?? {}), [DOC_REF]: proposal.reference } } : {};
        return partyId ? { ...l, ...doc, partyId } : { ...l, ...doc };
      });
      // FIN-AP-02: a bank-detail hold stops a payment, never the liability: a supplier's bill is still recorded.
      if (deps.paymentHolds && proposal.voucherType === "payment") {
        const held = await deps.paymentHolds(lines.map((l) => l.partyId).filter((p): p is string => !!p), tx);
        if (held.length) throw new AgentError("party_hold", `payments to ${held.map((h) => h.partyId).join(", ")} are held: bank details changed and not yet verified and released (POL-501)`);
      }
      const requestId = `req-doc-${row.doc_id}`, journalId = stableId("journal", `${tenantId}/${requestId}`);
      await tx`UPDATE agent.document_drafts SET status = 'approved', request_id = ${requestId}, journal_id = ${journalId},
               resolved_by = ${principal}, resolved_at = now() WHERE tenant_id = ${tenantId} AND draft_id = ${draftId}`;
      await this.store.append("agent", tenantId, { streamId: `${tenantId}/document-draft/${draftId}`, expected: "no_stream", events: [
        { type: "DocumentDraftApproved", data: { draftId, lines } },
        { type: "PostingRequested", data: { requestId, bookId: row.book_id, txnDate: proposal.txnDate, narration: proposal.narration,
          voucherType: proposal.voucherType, lines, provisional: false, autonomy: "human", sourceStream: `${tenantId}/document/${row.doc_id}` } },
      ] }, { principal }, tx);
      return { requestId, journalId };
    });
  }

  async reject(tenantId: string, draftId: string, principal: string, reason: string) {
    return this.store.tenantTx(tenantId, async (tx) => {
      const [row] = await tx<{ book_id: string; status: string }[]>`SELECT book_id, status FROM agent.document_drafts WHERE tenant_id = ${tenantId} AND draft_id = ${draftId} FOR UPDATE`;
      if (!row) throw new AgentError("not_found", `no document draft ${draftId}`);
      await this.guard.permit(tenantId, principal, "draft.decide", { book: row.book_id }, tx);
      if (row.status !== "queued") throw new AgentError("not_open", `document draft ${draftId} is ${row.status}`);
      await tx`UPDATE agent.document_drafts SET status = 'rejected', resolved_by = ${principal}, resolved_at = now() WHERE tenant_id = ${tenantId} AND draft_id = ${draftId}`;
      await this.store.append("agent", tenantId, { streamId: `${tenantId}/document-draft/${draftId}`, expected: "no_stream",
        events: [{ type: "DocumentDraftRejected", data: { draftId, reason } }] }, { principal }, tx);
    });
  }
}
