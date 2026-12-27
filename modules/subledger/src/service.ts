/**
 * Payables and receivables (FIN-AP-01..04, AP-06, FIN-REV-04..06). The open items are the GL's own control-account
 * lines (openitems.ts); this service keeps what the subledger adds in one sealed event stream per book
 * (`<tenant>/subledger/<book>`): disputes, collection notes and reminders, duplicate reviews, party statement
 * reconciliations and their cases, and payment batches from approval to release. Every read and write goes through
 * the identity module's authorization first.
 */
import type { TransactionSql } from "postgres";
import { canonical, sha256, stableId, type BankDetails, type Envelope, type EventData } from "@kuber/contracts";
import type { EventStore, ModuleGuard } from "@kuber/eventstore";
import { DOC_DIM, normalizeDocNo, type BookState, type GeneralLedger, type PartyMaster } from "@kuber/gl";
import { ageing, isSideAccount, openItems, pairKey, possibleDuplicates, reconcileStatement, sideLines, type OpenItem, type Side, type StatementLine, type Unapplied } from "./openitems.ts";

export class SubledgerError extends Error {
  constructor(public code: string, message: string, public status = 409) { super(message); }
}

export const subledgerStream = (tenant: string, book: string) => `${tenant}/subledger/${book}`;

export interface Dispute { caseId: string; side: Side; itemId: string; partyId: string; amount: string; reason: string; status: "open" | "resolved"; raisedBy: string; raisedAt: string; resolution?: string }
export interface Note { noteId: string; side: Side; partyId: string; itemId: string | null; kind: EventData<"OpenItemNoted">["kind"]; note: string; on: string;
  amount: string | null; promisedFor: string | null; by: string }
export interface StatementCase { caseId: string; side: Side; partyId: string; reconciliationId: string; kind: EventData<"StatementDifferenceRaised">["kind"];
  docNo: string | null; itemId: string | null; statementAmount: string | null; bookAmount: string | null; status: "open" | "resolved"; resolution?: string }
/**
 * FIN-AP-05 payment states. approved → (export) → submitted → acknowledged → settled, with unknown (no answer from the bank:
 * blocks everything but an inquiry), rejected (by the bank; frees the reservation) and voided (never submitted). A settled
 * item can later be returned. "settled" also covers batches released before FIN-AP-05, which settled the bill on release.
 */
export type BatchStatus = "approved" | "submitted" | "unknown" | "acknowledged" | "settled" | "rejected" | "voided";
export interface Batch {
  batchId: string; planId: string; bankGlAccountId: string; payOn: string; items: EventData<"PaymentBatchApproved">["items"]; total: string;
  preparedBy: string; approvedBy: string; status: BatchStatus; exports: { exportNo: number; fileHash: string; by: string; at: string }[];
  submissions: { exportNo: number; fileHash: string; channel: string; submissionRef: string; by: string; at: string }[];
  inquiries: { submissionRef: string; inquiryRef: string; finding: string; bankReference: string | null; note: string; by: string; at: string }[];
  unknownNote?: string; bankReference?: string; releasedBy?: string; journalIds?: string[]; voidReason?: string; rejectReason?: string;
  /** The acknowledgement journal (Dr payments in transit, Cr bank) and the settlement journal (Dr the bills, Cr payments in transit). */
  ackJournalId?: string; settleJournalId?: string; statementTxnIds?: string[];
  returns: { itemId: string; amount: string; journalId: string; statementTxnId: string; reason: string; by: string; at: string }[];
  /** Released before FIN-AP-05: the bill was settled on release, with no statement evidence. */
  legacy?: boolean;
}
export interface SubledgerState {
  version: number; disputes: Map<string, Dispute>; notes: Note[]; reviewed: Set<string>; reconciliations: EventData<"PartyStatementReconciled">[];
  cases: Map<string, StatementCase>; batches: Map<string, Batch>;
}

export function evolveSubledger(s: SubledgerState, e: Envelope): SubledgerState {
  const n = { ...s, version: e.streamVersion };
  switch (e.type) {
    case "OpenItemDisputed": {
      const d = e.data as EventData<"OpenItemDisputed">;
      n.disputes = new Map(s.disputes).set(d.caseId, { caseId: d.caseId, side: d.side, itemId: d.itemId, partyId: d.partyId, amount: d.amount, reason: d.reason,
        status: "open", raisedBy: e.meta.principal, raisedAt: e.recordedAt });
      return n;
    }
    case "OpenItemDisputeResolved": {
      const d = e.data as EventData<"OpenItemDisputeResolved">, x = s.disputes.get(d.caseId);
      if (x) n.disputes = new Map(s.disputes).set(d.caseId, { ...x, status: "resolved", resolution: d.resolution });
      return n;
    }
    case "OpenItemNoted": {
      const d = e.data as EventData<"OpenItemNoted">;
      n.notes = [...s.notes, { noteId: d.noteId, side: d.side, partyId: d.partyId, itemId: d.itemId, kind: d.kind, note: d.note, on: d.on, amount: d.amount, promisedFor: d.promisedFor, by: e.meta.principal }];
      return n;
    }
    case "DuplicateReviewed": {
      const d = e.data as EventData<"DuplicateReviewed">;
      n.reviewed = new Set(s.reviewed).add(pairKey(d.itemIds[0]!, d.itemIds[1]!));
      return n;
    }
    case "PartyStatementReconciled":
      n.reconciliations = [...s.reconciliations, e.data as EventData<"PartyStatementReconciled">];
      return n;
    case "StatementDifferenceRaised": {
      const d = e.data as EventData<"StatementDifferenceRaised">;
      n.cases = new Map(s.cases).set(d.caseId, { caseId: d.caseId, side: d.side, partyId: d.partyId, reconciliationId: d.reconciliationId, kind: d.kind, docNo: d.docNo,
        itemId: d.itemId, statementAmount: d.statementAmount, bookAmount: d.bookAmount, status: "open" });
      return n;
    }
    case "StatementDifferenceResolved": {
      const d = e.data as EventData<"StatementDifferenceResolved">, x = s.cases.get(d.caseId);
      if (x) n.cases = new Map(s.cases).set(d.caseId, { ...x, status: "resolved", resolution: d.resolution });
      return n;
    }
    case "PaymentBatchApproved": {
      const d = e.data as EventData<"PaymentBatchApproved">;
      n.batches = new Map(s.batches).set(d.batchId, { batchId: d.batchId, planId: d.planId, bankGlAccountId: d.bankGlAccountId, payOn: d.payOn, items: d.items, total: d.total,
        preparedBy: d.preparedBy, approvedBy: d.approvedBy, status: "approved", exports: [], submissions: [], inquiries: [], returns: [] });
      return n;
    }
    case "PaymentBatchExported": {
      const d = e.data as EventData<"PaymentBatchExported">, b = s.batches.get(d.batchId);
      if (b) n.batches = new Map(s.batches).set(d.batchId, { ...b, exports: [...b.exports, { exportNo: d.exportNo, fileHash: d.fileHash, by: e.meta.principal, at: e.recordedAt }] });
      return n;
    }
    case "PaymentBatchReleased": {
      const d = e.data as EventData<"PaymentBatchReleased">, b = s.batches.get(d.batchId);
      if (b) n.batches = new Map(s.batches).set(d.batchId, { ...b, status: "settled", legacy: true, bankReference: d.bankReference, releasedBy: d.releasedBy, journalIds: d.journalIds });
      return n;
    }
    case "PaymentBatchSubmitted": {
      const d = e.data as EventData<"PaymentBatchSubmitted">, b = s.batches.get(d.batchId);
      if (b) n.batches = new Map(s.batches).set(d.batchId, { ...b, status: "submitted", unknownNote: undefined,
        submissions: [...b.submissions, { exportNo: d.exportNo, fileHash: d.fileHash, channel: d.channel, submissionRef: d.submissionRef, by: e.meta.principal, at: e.recordedAt }] });
      return n;
    }
    case "PaymentOutcomeUnknown": {
      const d = e.data as EventData<"PaymentOutcomeUnknown">, b = s.batches.get(d.batchId);
      if (b) n.batches = new Map(s.batches).set(d.batchId, { ...b, status: "unknown", unknownNote: d.note });
      return n;
    }
    case "PaymentBatchInquired": {
      const d = e.data as EventData<"PaymentBatchInquired">, b = s.batches.get(d.batchId);
      if (!b) return n;
      // received: the bank has it, so it is submitted (its acceptance is recorded next); not received: it may be submitted
      // again (as a marked re-export); rejected: refused by the bank.
      const status: BatchStatus = d.finding === "received" ? "submitted" : d.finding === "not_received" ? "approved" : "rejected";
      n.batches = new Map(s.batches).set(d.batchId, { ...b, status, unknownNote: undefined, ...(d.finding === "rejected" ? { rejectReason: d.note } : {}),
        ...(d.bankReference ? { bankReference: d.bankReference } : {}),
        inquiries: [...b.inquiries, { submissionRef: d.submissionRef, inquiryRef: d.inquiryRef, finding: d.finding, bankReference: d.bankReference, note: d.note, by: e.meta.principal, at: e.recordedAt }] });
      return n;
    }
    case "PaymentBatchAcknowledged": {
      const d = e.data as EventData<"PaymentBatchAcknowledged">, b = s.batches.get(d.batchId);
      if (b) n.batches = new Map(s.batches).set(d.batchId, { ...b, status: "acknowledged", bankReference: d.bankReference, releasedBy: d.acknowledgedBy, ackJournalId: d.journalId, journalIds: [d.journalId] });
      return n;
    }
    case "PaymentBatchRejected": {
      const d = e.data as EventData<"PaymentBatchRejected">, b = s.batches.get(d.batchId);
      if (b) n.batches = new Map(s.batches).set(d.batchId, { ...b, status: "rejected", rejectReason: d.reason, ...(d.bankReference ? { bankReference: d.bankReference } : {}),
        journalIds: [...(b.journalIds ?? []), ...(d.reversalJournalId ? [d.reversalJournalId] : [])] });
      return n;
    }
    case "PaymentBatchSettled": {
      const d = e.data as EventData<"PaymentBatchSettled">, b = s.batches.get(d.batchId);
      if (b) n.batches = new Map(s.batches).set(d.batchId, { ...b, status: "settled", settleJournalId: d.journalId, statementTxnIds: d.statementTxnIds, journalIds: [...(b.journalIds ?? []), d.journalId] });
      return n;
    }
    case "PaymentItemReturned": {
      const d = e.data as EventData<"PaymentItemReturned">, b = s.batches.get(d.batchId);
      if (b) n.batches = new Map(s.batches).set(d.batchId, { ...b, returns: [...b.returns, { itemId: d.itemId, amount: d.amount, journalId: d.journalId, statementTxnId: d.statementTxnId,
        reason: d.reason, by: e.meta.principal, at: e.recordedAt }], journalIds: [...(b.journalIds ?? []), d.journalId] });
      return n;
    }
    case "PaymentBatchVoided": {
      const d = e.data as EventData<"PaymentBatchVoided">, b = s.batches.get(d.batchId);
      if (b) n.batches = new Map(s.batches).set(d.batchId, { ...b, status: "voided", voidReason: d.reason });
      return n;
    }
    default:
      return n;
  }
}
export const emptySubledger = (): SubledgerState => ({ version: 0, disputes: new Map(), notes: [], reviewed: new Set(), reconciliations: [], cases: new Map(), batches: new Map() });

/** The sha256 a payment batch records of a party's released beneficiary details (FIN-AP-04). */
export const beneficiaryHash = (bank: BankDetails) => sha256(canonical({ accountNumber: bank.accountNumber.replace(/^0+/, ""), ifsc: bank.ifsc.toUpperCase(), holder: bank.holderName.trim() }));

export interface SubledgerDeps {
  store: EventStore; gl: GeneralLedger; parties: PartyMaster; guard: ModuleGuard; clock: () => string;
}

/** Batch states in which the items' amounts stay reserved: the money may still leave (or has, but has not settled). */
export const RESERVING: ReadonlySet<BatchStatus> = new Set(["approved", "submitted", "unknown", "acknowledged"]);
/** Batch states whose payment is not in the books yet (from acceptance on it is an outstanding payment on the bank account). */
export const UNPOSTED: ReadonlySet<BatchStatus> = new Set(["approved", "submitted", "unknown"]);
/** Amounts each item has reserved in payment batches that are not yet settled, rejected or voided. */
export function reservations(s: SubledgerState, except?: string): Map<string, bigint> {
  const r = new Map<string, bigint>();
  for (const b of s.batches.values()) {
    if (!RESERVING.has(b.status) || b.batchId === except) continue;
    for (const it of b.items) r.set(it.itemId, (r.get(it.itemId) ?? 0n) + BigInt(it.amount));
  }
  return r;
}

/**
 * FIN-AP-05: statement evidence from the bank module. A payment is settled only when statement lines of a registered bank
 * account cleared its acknowledgement journal; a return is evidenced by a statement line (money in) of that account.
 */
export interface PaymentEvidence {
  /** Is the ledger account a registered bank account with statements (only those can settle a payment)? */
  registered(tenant: string, book: string, glAccountId: string): Promise<boolean>;
  /** What statement lines cleared of a journal's line on the account (signed, + = money in), and which lines. */
  cleared(tenant: string, book: string, glAccountId: string, journalId: string, tx?: TransactionSql): Promise<{ amount: bigint; txnIds: string[] }>;
  /** A statement line of the book: its account, date, signed amount, entries it already cleared, and whether it was posted as new. */
  line(tenant: string, book: string, txnId: string, tx?: TransactionSql): Promise<{ glAccountId: string; txnDate: string; amount: bigint; clearedTo: string[]; posted: boolean } | null>;
  /** Record that a statement line clears a journal (in the commit's transaction). */
  clear(tx: TransactionSql, tenant: string, c: { bookId: string; glAccountId: string; txnId: string; txnDate: string; journalId: string; amount: bigint; by: string }): Promise<void>;
}

/** FIN-CASH-04: what a registered bank account may pay on a date, by bank evidence (the cash module provides it). */
export type CashLimit = (tenant: string, book: string, glAccountId: string, asOf: string) => Promise<{
  usable: bigint | null; restricted: bigint; stale: boolean; bankAsOf: string | null; ageDays: number | null; staleDays: number | null } | null>;

export class SubledgerService {
  /** Set by the cell once the cash module exists; payment proposals are then limited by bank evidence and restrictions. */
  cashLimit: CashLimit | null = null;
  /** Set by the cell once the bank module exists: without it no payment can settle (FIN-AP-05). */
  evidence: PaymentEvidence | null = null;
  constructor(private d: SubledgerDeps) {}

  async state(tenant: string, book: string, tx?: TransactionSql): Promise<SubledgerState> {
    return (await this.d.store.readStream(tenant, subledgerStream(tenant, book), 0, tx)).reduce(evolveSubledger, emptySubledger());
  }

  /** Append under the stream lock after `decide` re-reads the state in the same transaction. */
  private async run(tenant: string, book: string, principal: string, action: string, decide: (s: SubledgerState, gl: BookState, tx: TransactionSql) => Promise<{ type: string; data: unknown }[]>,
                    tx?: TransactionSql) {
    const go = async (t: TransactionSql) => {
      await this.d.guard.permit(tenant, principal, action, { book }, t);
      const stream = subledgerStream(tenant, book);
      await t`SELECT pg_advisory_xact_lock(hashtextextended(${stream}, 0))`;
      const s = await this.state(tenant, book, t);
      const gl = await this.d.gl.state(tenant, book);
      if (!gl.exists) throw new SubledgerError("no_book", `no book ${book}`, 404);
      const events = await decide(s, gl, t);
      if (!events.length) return { state: s, events: [] as Envelope[] };
      const written = await this.d.store.append("subledger", tenant, { streamId: stream, expected: s.version, events: events as never }, { principal }, t);
      return { state: written.reduce(evolveSubledger, s), events: written };
    };
    return tx ? go(tx) : this.d.store.tenantTx(tenant, go);
  }

  /** Party credit terms on a date, cached for one computation. */
  private termsLookup(tenant: string) {
    const cache = new Map<string, Awaited<ReturnType<PartyMaster["get"]>>>();
    return {
      prefetch: async (ids: Iterable<string>) => { for (const id of new Set(ids)) if (!cache.has(id)) cache.set(id, await this.d.parties.get(tenant, id)); },
      creditDays: (partyId: string, _date: string) => cache.get(partyId)?.terms?.creditDays ?? null,
      msme: (partyId: string) => cache.get(partyId)?.terms?.msme === true,
      name: (partyId: string) => cache.get(partyId)?.name ?? null,
      party: (partyId: string) => cache.get(partyId) ?? null,
    };
  }

  /** Open items of a side computed from the ledger as of a date (no authorization: callers check it). */
  async compute(tenant: string, book: string, side: Side, asOf: string, opts: { partyId?: string; gl?: BookState } = {}) {
    const gl = opts.gl ?? await this.d.gl.state(tenant, book);
    if (!gl.exists) throw new SubledgerError("no_book", `no book ${book}`, 404);
    const lines = sideLines(gl, side, { asOf, ...(opts.partyId ? { partyId: opts.partyId } : {}) });
    const terms = this.termsLookup(tenant);
    await terms.prefetch(lines.map((l) => l.partyId));
    const { items, unapplied } = openItems(lines, side, asOf, terms.creditDays);
    return { gl, lines, items, unapplied, terms };
  }

  /**
   * The payables or receivables view at a date (FIN-AP-01/03, FIN-REV-05): items with their disputes, reservations and
   * notes, ageing by due date with disputed, held and unapplied amounts shown separately, possible duplicates for review,
   * and open statement cases.
   */
  async view(tenant: string, book: string, principal: string, side: Side, asOf?: string, partyId?: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    return this.report(tenant, book, side, asOf, partyId);
  }

  /** The posted trade-control lines behind a party balance, including settlements and reversals. */
  async partyLedger(tenant: string, book: string, principal: string, side: Side, i: { party: string; from: string; to: string; offset: number }) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    if (i.from > i.to) throw new SubledgerError("bad_period", "Choose a ledger start on or before the end date.", 400);
    const gl = await this.d.gl.state(tenant, book);
    if (!gl.exists) throw new SubledgerError("no_book", `no book ${book}`, 404);
    const party = await this.d.parties.get(tenant, i.party, i.to);
    const pageSize = 100;
    let opening = 0n, debits = 0n, credits = 0n, count = 0;
    const rows: { journalId: string; lineNo: number; date: string; narration: string; docNo: string | null; voucherType: string;
      accountId: string; accountName: string; debit: string; credit: string; balance: string }[] = [];
    // The journal map is in posting order. Stable sorting preserves that order within each date.
    const journals = [...gl.journals].filter(([, j]) => j.txnDate <= i.to).sort(([, a], [, b]) => a.txnDate.localeCompare(b.txnDate));
    for (const [journalId, journal] of journals) {
      for (const [index, line] of journal.lines.entries()) {
        if (line.partyId !== i.party) continue;
        const account = gl.accounts.get(line.accountId);
        if (!account || !isSideAccount(account, side)) continue;
        const amount = BigInt(line.amount);
        if (journal.txnDate < i.from) { opening += amount; continue; }
        const debit = amount > 0n ? amount : 0n;
        const credit = amount < 0n ? -amount : 0n;
        debits += debit;
        credits += credit;
        if (count >= i.offset && rows.length < pageSize) rows.push({
          journalId, lineNo: index + 1, date: journal.txnDate, narration: journal.narration, docNo: line.dimensions?.[DOC_DIM] ?? null,
          voucherType: journal.voucherType, accountId: line.accountId, accountName: account.name, debit: debit.toString(),
          credit: credit.toString(), balance: (opening + debits - credits).toString(),
        });
        count++;
      }
    }
    return { partyName: party?.name ?? i.party, from: i.from, to: i.to, currency: gl.config.functionalCurrency.code,
      opening: opening.toString(), debits: debits.toString(), credits: credits.toString(), closing: (opening + debits - credits).toString(),
      rows, count, offset: i.offset, previous: i.offset > 0 ? Math.max(0, i.offset - pageSize) : null,
      next: i.offset + rows.length < count ? i.offset + rows.length : null };
  }

  /** The view without its authorization check (the ops service has checked it). */
  async report(tenant: string, book: string, side: Side, asOf?: string, partyId?: string) {
    const on = asOf ?? this.d.clock();
    const { items, unapplied, terms, gl } = await this.compute(tenant, book, side, on, partyId ? { partyId } : {});
    const s = await this.state(tenant, book);
    const disputed = new Map<string, bigint>();
    for (const d of s.disputes.values()) if (d.status === "open" && d.side === side) disputed.set(d.itemId, (disputed.get(d.itemId) ?? 0n) + BigInt(d.amount));
    const held = new Set((await this.d.parties.holds(tenant, items.map((i) => i.partyId))).map((h) => h.partyId));
    const reserved = side === "payable" ? reservations(s) : new Map<string, bigint>();
    const frozen = frozenFor(s, side);
    const open = items.filter((i) => i.status !== "settled");
    return {
      side, asOf: on,
      items: open.map((i) => ({ ...i, partyName: terms.name(i.partyId), msme: terms.msme(i.partyId), tax: taxOf(gl, i.journalId), disputed: (disputed.get(i.itemId) ?? 0n).toString(), reserved: (reserved.get(i.itemId) ?? 0n).toString(),
        held: held.has(i.partyId), remindersFrozen: frozen.has(i.itemId) || frozen.has(`party:${i.partyId}`) })),
      unapplied: unapplied.map((u) => ({ ...u, partyName: terms.name(u.partyId) })),
      ageing: ageing(open, unapplied, disputed, held),
      possibleDuplicates: possibleDuplicates(items, s.reviewed).map((p) => ({ a: p.a.itemId, b: p.b.itemId, partyId: p.a.partyId, amount: p.a.amount, reason: p.reason })),
      disputes: [...s.disputes.values()].filter((d) => d.side === side && (!partyId || d.partyId === partyId)),
      notes: s.notes.filter((n) => n.side === side && (!partyId || n.partyId === partyId)),
      cases: [...s.cases.values()].filter((c) => c.side === side && c.status === "open" && (!partyId || c.partyId === partyId)),
      parties: Object.fromEntries([...new Set([...items, ...unapplied].map((i) => i.partyId))].map((p) => [p, terms.name(p)])),
    };
  }

  private async itemOf(tenant: string, book: string, side: Side, itemId: string, gl: BookState): Promise<OpenItem> {
    const { items } = await this.compute(tenant, book, side, "9999-12-31", { gl });
    const it = items.find((i) => i.itemId === itemId);
    if (!it) throw new SubledgerError("no_item", `no ${side} item ${itemId} in book ${book}`, 404);
    return it;
  }

  /** FIN-AP-03 / FIN-REV-05: dispute all or part of an item. The balance stays in ageing and cash views, marked disputed. */
  async dispute(tenant: string, book: string, principal: string, i: { side: Side; itemId: string; amount?: string; reason: string }) {
    const caseId = stableId("dispute", `${tenant}/${book}/${i.itemId}/${this.d.clock()}/${i.reason}`);
    const r = await this.run(tenant, book, principal, "subledger.manage", async (s, gl) => {
      if (s.disputes.has(caseId)) return [];
      const it = await this.itemOf(tenant, book, i.side, i.itemId, gl);
      if (it.status === "settled") throw new SubledgerError("settled", `${i.itemId} is settled: nothing is left to dispute`);
      const open = BigInt(it.inrOpen), amount = i.amount === undefined ? open : BigInt(i.amount);
      if (amount <= 0n || amount > open) throw new SubledgerError("bad_amount", `a dispute is for more than zero and at most the open ${open} paise`, 400);
      if (i.reason.trim().length < 3) throw new SubledgerError("reason_required", "a dispute needs a reason", 400);
      return [{ type: "OpenItemDisputed", data: { caseId, bookId: book, side: i.side, itemId: i.itemId, partyId: it.partyId, amount: amount.toString(), reason: i.reason.trim() } }];
    });
    return r.state.disputes.get(caseId)!;
  }

  async resolveDispute(tenant: string, book: string, principal: string, caseId: string, resolution: string) {
    const r = await this.run(tenant, book, principal, "subledger.manage", async (s) => {
      const d = s.disputes.get(caseId);
      if (!d) throw new SubledgerError("no_case", `no dispute ${caseId}`, 404);
      if (d.status === "resolved") return [];
      if (resolution.trim().length < 3) throw new SubledgerError("reason_required", "a resolution needs a few words", 400);
      return [{ type: "OpenItemDisputeResolved", data: { caseId, bookId: book, resolution: resolution.trim() } }];
    });
    return r.state.disputes.get(caseId)!;
  }

  /**
   * FIN-REV-05: a promise to pay, a collection action, a reminder, or freezing reminders for an item or a whole party.
   * A reminder needs `collections.remind` (configured authorization) and is refused while reminders are frozen or the
   * item is disputed; freezing never removes the balance from ageing.
   */
  async note(tenant: string, book: string, principal: string, i: { side: Side; partyId: string; itemId?: string | null; kind: Note["kind"]; note: string;
    amount?: string | null; promisedFor?: string | null }) {
    const noteId = stableId("note", `${tenant}/${book}/${i.partyId}/${i.itemId ?? ""}/${i.kind}/${this.d.clock()}/${i.note}`);
    const r = await this.run(tenant, book, principal, i.kind === "reminder" ? "collections.remind" : "subledger.manage", async (s, gl) => {
      if (s.notes.some((n) => n.noteId === noteId)) return [];
      if (i.itemId) {
        const it = await this.itemOf(tenant, book, i.side, i.itemId, gl);
        if (it.partyId !== i.partyId) throw new SubledgerError("wrong_party", `${i.itemId} is not ${i.partyId}'s`, 400);
      }
      if (i.kind === "promise" && (!i.promisedFor || !i.amount)) throw new SubledgerError("bad_request", "a promise to pay needs an amount and a date", 400);
      if (i.kind === "reminder") {
        const frozen = frozenFor(s, i.side);
        if (frozen.has(`party:${i.partyId}`) || (i.itemId && frozen.has(i.itemId))) throw new SubledgerError("reminders_frozen", "reminders are frozen for this party or item: unfreeze them first");
        const disputedOpen = [...s.disputes.values()].some((d) => d.status === "open" && d.partyId === i.partyId && (!i.itemId || d.itemId === i.itemId));
        if (disputedOpen) throw new SubledgerError("disputed", "an open dispute covers this: resolve it before sending a reminder");
      }
      return [{ type: "OpenItemNoted", data: { noteId, bookId: book, side: i.side, partyId: i.partyId, itemId: i.itemId ?? null, kind: i.kind, note: i.note.trim(),
        on: this.d.clock(), amount: i.amount ?? null, promisedFor: i.promisedFor ?? null } }];
    });
    return r.state.notes.find((n) => n.noteId === noteId)!;
  }

  /** FIN-AP-01: two similar items reviewed and confirmed as different documents. */
  async reviewDuplicate(tenant: string, book: string, principal: string, i: { side: Side; a: string; b: string; reason: string }) {
    await this.run(tenant, book, principal, "subledger.manage", async (s, gl) => {
      if (s.reviewed.has(pairKey(i.a, i.b))) return [];
      await this.itemOf(tenant, book, i.side, i.a, gl); await this.itemOf(tenant, book, i.side, i.b, gl);
      if (i.reason.trim().length < 3) throw new SubledgerError("reason_required", "say why they are different documents", 400);
      return [{ type: "DuplicateReviewed", data: { bookId: book, side: i.side, itemIds: [i.a, i.b], decision: "distinct", reason: i.reason.trim() } }];
    });
    return { reviewed: true };
  }

  /**
   * FIN-AP-03: reconcile a party's statement to the books as of its date, by document. Each difference raises a case
   * (owner: whoever reconciles); a missing supplier credit therefore never disappears into a net total.
   */
  async reconcileStatement(tenant: string, book: string, principal: string, i: { side: Side; partyId: string; asOf: string; statementBalance: string; lines: StatementLine[] }) {
    const contentHash = sha256(canonical({ partyId: i.partyId, asOf: i.asOf, statementBalance: i.statementBalance, lines: i.lines }));
    const reconciliationId = stableId("party-statement", `${tenant}/${book}/${contentHash}`);
    const r = await this.run(tenant, book, principal, "subledger.manage", async (s, gl) => {
      if (s.reconciliations.some((x) => x.reconciliationId === reconciliationId)) return [];
      const { items, lines } = await this.compute(tenant, book, i.side, i.asOf, { gl, partyId: i.partyId });
      const settlementsByDoc = new Map<string, bigint>();
      for (const l of lines) if (l.doc && (l.bill || l.unit < 0n)) settlementsByDoc.set(normalizeDocNo(l.doc), (settlementsByDoc.get(normalizeDocNo(l.doc)) ?? 0n) + l.inr);
      const { matched, differences } = reconcileStatement(i.lines, items, settlementsByDoc);
      const bookBalance = lines.reduce((a, l) => a + l.inr, 0n);
      const events: { type: string; data: unknown }[] = [];
      const caseIds: string[] = [];
      for (const d of differences) {
        const caseId = stableId("statement-case", `${reconciliationId}/${d.kind}/${d.docNo ?? d.itemId}`);
        caseIds.push(caseId);
        events.push({ type: "StatementDifferenceRaised", data: { caseId, bookId: book, side: i.side, partyId: i.partyId, reconciliationId, ...d } });
      }
      const balanceDiff = BigInt(i.statementBalance) - bookBalance;
      if (balanceDiff !== 0n && !differences.length) {
        const caseId = stableId("statement-case", `${reconciliationId}/balance`);
        caseIds.push(caseId);
        events.push({ type: "StatementDifferenceRaised", data: { caseId, bookId: book, side: i.side, partyId: i.partyId, reconciliationId, kind: "amount_differs", docNo: null, itemId: null,
          statementAmount: i.statementBalance, bookAmount: bookBalance.toString() } });
      }
      return [{ type: "PartyStatementReconciled", data: { reconciliationId, bookId: book, side: i.side, partyId: i.partyId, asOf: i.asOf, contentHash,
        statementBalance: i.statementBalance, bookBalance: bookBalance.toString(), matched: matched.length, differences: caseIds.length, caseIds } }, ...events];
    });
    const rec = r.state.reconciliations.find((x) => x.reconciliationId === reconciliationId)!;
    return { ...rec, cases: rec.caseIds.map((id) => r.state.cases.get(id)!) };
  }

  async resolveCase(tenant: string, book: string, principal: string, caseId: string, resolution: string) {
    const r = await this.run(tenant, book, principal, "subledger.manage", async (s) => {
      const c = s.cases.get(caseId);
      if (!c) throw new SubledgerError("no_case", `no statement case ${caseId}`, 404);
      if (c.status === "resolved") return [];
      if (resolution.trim().length < 3) throw new SubledgerError("reason_required", "a resolution needs a few words", 400);
      return [{ type: "StatementDifferenceResolved", data: { caseId, bookId: book, resolution: resolution.trim() } }];
    });
    return r.state.cases.get(caseId)!;
  }

  // ---------------------------------------------------------------- payments (FIN-AP-04, AP-06)

  /** Parties with a payment hold (an unreleased bank-detail change, POL-501). */
  async heldParties(tenant: string, ids: string[]): Promise<Set<string>> {
    return new Set((await this.d.parties.holds(tenant, [...new Set(ids)])).map((h) => h.partyId));
  }

  /** The released beneficiary of a party today, and its hash, or why it cannot be paid. */
  async beneficiary(tenant: string, partyId: string) {
    const p = await this.d.parties.get(tenant, partyId, this.d.clock());
    if (!p) return { ok: false as const, reason: `no party ${partyId}` };
    if (p.hold) return { ok: false as const, reason: "a bank-detail change is pending (POL-501): payments are held" };
    if (!p.bank) return { ok: false as const, reason: "no verified and released bank details" };
    return { ok: true as const, name: p.name, bank: p.bank, hash: beneficiaryHash(p.bank) };
  }

  /** Ext step of a committed payment proposal: re-check every residual, reservation and beneficiary under the lock, then record the approved batch. */
  async approveBatch(tx: TransactionSql, ctx: { tenant: string; book: string; principal: string; approvedBy: string | null; planId: string },
                     p: { batchId: string; bankGlAccountId: string; payOn: string; items: EventData<"PaymentBatchApproved">["items"]; preparedBy: string }) {
    const approver = ctx.approvedBy ?? ctx.principal;
    await this.run(ctx.tenant, ctx.book, ctx.principal, "read", async (s, gl) => {
      const prior = s.batches.get(p.batchId);
      if (prior?.planId === ctx.planId) return [];
      if (prior) throw new SubledgerError("already_reserved", `the same payments were already approved as batch ${p.batchId} (plan ${prior.planId}); prepare a new proposal for anything still unpaid`);
      const reserved = reservations(s);
      const { items } = await this.compute(ctx.tenant, ctx.book, "payable", "9999-12-31", { gl });
      for (const it of p.items) {
        const cur = items.find((x) => x.itemId === it.itemId);
        const free = cur ? BigInt(cur.inrOpen) - (reserved.get(it.itemId) ?? 0n) : 0n;
        if (BigInt(it.amount) > free) throw new SubledgerError("already_reserved", `${it.itemId} has ${free > 0n ? free : 0n} paise free to pay; this batch pays ${it.amount} (another approved batch or a payment took the rest)`);
        const b = await this.beneficiary(ctx.tenant, it.partyId);
        if (!b.ok || b.hash !== it.beneficiary) throw new SubledgerError("beneficiary_changed", `${it.partyId}'s bank details changed since the proposal was prepared${b.ok ? "" : `: ${b.reason}`}; prepare it again`);
      }
      const total = p.items.reduce((a, x) => a + BigInt(x.amount), 0n);
      return [{ type: "PaymentBatchApproved", data: { batchId: p.batchId, bookId: ctx.book, planId: ctx.planId, bankGlAccountId: p.bankGlAccountId, payOn: p.payOn,
        items: p.items, total: total.toString(), preparedBy: p.preparedBy, approvedBy: approver } }];
    }, tx);
    return `approved payment batch ${p.batchId} (${p.items.length} item(s))`;
  }

  /**
   * FIN-AP-06: the payment file of an approved batch, with its hash. A second export of the same batch is recorded and
   * marked as a re-export of that batch in the file itself, so it can never pass for a new approved batch.
   */
  async exportBatch(tenant: string, book: string, principal: string, batchId: string) {
    let file = "", exportNo = 0, fileHash = "";
    await this.run(tenant, book, principal, "payments.export", async (s) => {
      const b = s.batches.get(batchId);
      if (!b) throw new SubledgerError("no_batch", `no payment batch ${batchId}`, 404);
      if (b.status !== "approved") throw new SubledgerError("not_open", `batch ${batchId} is ${b.status}: only an approved batch is exported`);
      exportNo = b.exports.length + 1;
      const rows: string[][] = [];
      for (const it of b.items) {
        const ben = await this.beneficiary(tenant, it.partyId);
        if (!ben.ok || ben.hash !== it.beneficiary) throw new SubledgerError("beneficiary_changed", `${it.partyId}'s bank details changed since approval: void the batch and propose it again`);
        rows.push([it.partyId, ben.bank.holderName, ben.bank.accountNumber, ben.bank.ifsc, rupees(it.amount), it.docNo ?? it.journalId, it.itemId]);
      }
      const head = [`# Q-Kuber payment batch ${batchId}`, `# export ${exportNo}${exportNo > 1 ? ` (RE-EXPORT of the same approved batch; earlier file ${b.exports.at(-1)!.fileHash})` : ""}`,
        `# value date ${b.payOn}; debit ledger account ${b.bankGlAccountId}; ${b.items.length} payment(s); total ${rupees(b.total)}; approved by ${b.approvedBy}`];
      file = [...head, "party,beneficiary_name,account_number,ifsc,amount_inr,reference,item", ...rows.map((r) => r.map(csv).join(","))].join("\n") + "\n";
      fileHash = sha256(file);
      return [{ type: "PaymentBatchExported", data: { batchId, bookId: book, exportNo, fileHash, format: "kuber-csv-v1" } }];
    });
    return { batchId, exportNo, reExport: exportNo > 1, fileHash, file, filename: `${batchId}-export-${exportNo}.csv` };
  }

  // ---------------------------------------------------------------- FIN-AP-05: the payment lifecycle

  private batchOf(s: SubledgerState, batchId: string) {
    const b = s.batches.get(batchId);
    if (!b) throw new SubledgerError("no_batch", `no payment batch ${batchId}`, 404);
    return b;
  }

  /**
   * The exported file was handed to the bank (uploaded to its portal, sent host-to-host or by API) under a submission
   * reference. Only the latest export is submitted, and only from "approved": a batch the bank may already hold is never
   * submitted again (an unknown outcome needs an inquiry first; a "not received" inquiry returns it to approved).
   */
  async submitBatch(tenant: string, book: string, principal: string, batchId: string, i: { channel: "bank_portal" | "host_to_host" | "api"; submissionRef: string }) {
    const ref = i.submissionRef.trim();
    const r = await this.run(tenant, book, principal, "payments.export", async (s) => {
      const b = this.batchOf(s, batchId);
      if (b.submissions.at(-1)?.submissionRef === ref && b.status !== "approved") return [];
      if (b.status === "unknown") throw new SubledgerError("outcome_unknown", `batch ${batchId}'s last submission (${b.submissions.at(-1)?.submissionRef}) has no known outcome: inquire with the bank by that reference before submitting anything`);
      if (b.status !== "approved") throw new SubledgerError("not_open", `batch ${batchId} is ${b.status}: only an approved batch is submitted`);
      const last = b.exports.at(-1);
      if (!last) throw new SubledgerError("not_exported", `export batch ${batchId}'s bank file before submitting it`);
      if (b.submissions.some((x) => x.exportNo === last.exportNo)) throw new SubledgerError("resubmission", `export ${last.exportNo} was already submitted; export the batch again (marked as a re-export) to submit it again`);
      if (ref.length < 3) throw new SubledgerError("reference_required", "give the submission reference the bank's portal or channel returned", 400);
      return [{ type: "PaymentBatchSubmitted", data: { batchId, bookId: book, exportNo: last.exportNo, fileHash: last.fileHash, channel: i.channel, submissionRef: ref } }];
    });
    return r.state.batches.get(batchId)!;
  }

  /** No answer from the bank after submission (a timeout, a portal error): the outcome is unknown, never "failed". */
  async markUnknown(tenant: string, book: string, principal: string, batchId: string, note: string) {
    const r = await this.run(tenant, book, principal, "payments.export", async (s) => {
      const b = this.batchOf(s, batchId);
      if (b.status === "unknown") return [];
      if (b.status !== "submitted") throw new SubledgerError("not_open", `batch ${batchId} is ${b.status}: only a submitted batch can have an unknown outcome`);
      if (note.trim().length < 3) throw new SubledgerError("reason_required", "say what happened (for example: portal timed out after upload)", 400);
      return [{ type: "PaymentOutcomeUnknown", data: { batchId, bookId: book, submissionRef: b.submissions.at(-1)!.submissionRef, note: note.trim() } }];
    });
    return r.state.batches.get(batchId)!;
  }

  /**
   * An inquiry with the bank by the original submission reference, the only way out of "unknown" (or out of a submitted
   * batch the bank never answered). received: it is with the bank (its acceptance is then recorded by release_payments);
   * not_received: the bank has no record, so the batch may be exported and submitted again; rejected: refused.
   */
  async inquire(tenant: string, book: string, principal: string, batchId: string, i: { inquiryRef: string; finding: "received" | "not_received" | "rejected"; bankReference?: string | null; note: string }) {
    const r = await this.run(tenant, book, principal, "payments.export", async (s) => {
      const b = this.batchOf(s, batchId);
      if (b.status !== "unknown" && b.status !== "submitted") throw new SubledgerError("not_open", `batch ${batchId} is ${b.status}: an inquiry resolves a submitted batch whose outcome is not known`);
      if (i.inquiryRef.trim().length < 3) throw new SubledgerError("reference_required", "give the bank's inquiry or ticket reference, or who at the bank answered and when", 400);
      if (i.note.trim().length < 3) throw new SubledgerError("reason_required", "say what the bank said", 400);
      return [{ type: "PaymentBatchInquired", data: { batchId, bookId: book, submissionRef: b.submissions.at(-1)!.submissionRef, inquiryRef: i.inquiryRef.trim(), finding: i.finding,
        bankReference: i.bankReference?.trim() || null, note: i.note.trim() } }];
    });
    return r.state.batches.get(batchId)!;
  }

  /** Ext step of release_payments: the bank accepted the batch; the acknowledgement journal moved it into payments in transit. */
  async acknowledgeBatch(tx: TransactionSql, ctx: { tenant: string; book: string; principal: string; planId: string }, p: { batchId: string; bankReference: string; journalId: string }) {
    await this.run(ctx.tenant, ctx.book, ctx.principal, "read", async (s) => {
      const b = this.batchOf(s, p.batchId);
      if (b.status === "acknowledged" && b.ackJournalId === p.journalId) return [];
      if (b.status !== "submitted") throw new SubledgerError("not_open", `batch ${p.batchId} is ${b.status}: only a submitted batch is acknowledged`);
      return [{ type: "PaymentBatchAcknowledged", data: { batchId: p.batchId, bookId: ctx.book, planId: ctx.planId, bankReference: p.bankReference, journalId: p.journalId, acknowledgedBy: ctx.principal } }];
    }, tx);
    return `payment batch ${p.batchId} acknowledged by the bank (reference ${p.bankReference}); the bills stay open until the statement shows it`;
  }

  /** Ext step of reject_payments: the bank refused the batch; the reservation is released (and the acknowledgement reversed, if any). */
  async rejectBatch(tx: TransactionSql, ctx: { tenant: string; book: string; principal: string; planId: string }, p: { batchId: string; reason: string; bankReference: string | null; reversalJournalId: string | null }) {
    await this.run(ctx.tenant, ctx.book, ctx.principal, "read", async (s, _gl, t) => {
      const b = this.batchOf(s, p.batchId);
      if (b.status === "rejected") return [];
      if (b.status !== "submitted" && b.status !== "acknowledged") throw new SubledgerError("not_open", `batch ${p.batchId} is ${b.status}: only a submitted or acknowledged batch can be rejected`);
      if (b.status === "acknowledged" && b.ackJournalId && this.evidence) {
        const c = await this.evidence.cleared(ctx.tenant, ctx.book, b.bankGlAccountId, b.ackJournalId, t);
        if (c.amount !== 0n) throw new SubledgerError("already_debited", `the statement already shows batch ${p.batchId} leaving the account (${c.txnIds.join(", ")}): record returns item by item instead`);
      }
      return [{ type: "PaymentBatchRejected", data: { batchId: p.batchId, bookId: ctx.book, reason: p.reason, bankReference: p.bankReference, planId: ctx.planId, reversalJournalId: p.reversalJournalId } }];
    }, tx);
    return `payment batch ${p.batchId} rejected by the bank; its amounts are free to pay again`;
  }

  /** Ext step of settle_payments: statement lines cleared the acknowledgement in full, so the bills are settled, once. */
  async settleBatch(tx: TransactionSql, ctx: { tenant: string; book: string; principal: string; planId: string }, p: { batchId: string; journalId: string }) {
    await this.run(ctx.tenant, ctx.book, ctx.principal, "read", async (s, _gl, t) => {
      const b = this.batchOf(s, p.batchId);
      if (b.status === "settled" && b.settleJournalId === p.journalId) return [];
      if (b.status !== "acknowledged" || !b.ackJournalId) throw new SubledgerError("not_open", `batch ${p.batchId} is ${b.status}: only an acknowledged batch settles`);
      if (!this.evidence) throw new SubledgerError("no_evidence", "no bank statement evidence is available in this deployment");
      const c = await this.evidence.cleared(ctx.tenant, ctx.book, b.bankGlAccountId, b.ackJournalId, t);
      if (c.amount !== -BigInt(b.total)) throw new SubledgerError("not_cleared", `the statement clears ${-c.amount} of batch ${p.batchId}'s ${b.total} paise; it settles only when the whole payment shows`);
      return [{ type: "PaymentBatchSettled", data: { batchId: p.batchId, bookId: ctx.book, planId: ctx.planId, journalId: p.journalId, statementTxnIds: c.txnIds } }];
    }, tx);
    return `payment batch ${p.batchId} settled from the bank statement`;
  }

  /** Ext step of record_payment_return: one settled item came back; its bill is reinstated and the statement line linked. */
  async returnItem(tx: TransactionSql, ctx: { tenant: string; book: string; principal: string; planId: string },
                   p: { batchId: string; itemId: string; statementTxnId: string; journalId: string; reason: string; txnDate: string }) {
    let item: Batch["items"][number] | undefined, bank = "";
    await this.run(ctx.tenant, ctx.book, ctx.principal, "read", async (s, _gl, t) => {
      const b = this.batchOf(s, p.batchId);
      bank = b.bankGlAccountId;
      if (b.returns.some((x) => x.itemId === p.itemId && x.journalId === p.journalId)) return [];
      if (b.status !== "settled") throw new SubledgerError("not_open", `batch ${p.batchId} is ${b.status}: only a settled payment can be returned`);
      item = b.items.find((x) => x.itemId === p.itemId);
      if (!item) throw new SubledgerError("no_item", `batch ${p.batchId} has no item ${p.itemId}`, 404);
      if (b.returns.some((x) => x.itemId === p.itemId)) throw new SubledgerError("already_returned", `${p.itemId} was already returned`);
      if (b.returns.some((x) => x.statementTxnId === p.statementTxnId)) throw new SubledgerError("line_used", `statement line ${p.statementTxnId} already evidences another return`);
      const line = await this.evidence?.line(ctx.tenant, ctx.book, p.statementTxnId, t);
      if (!line || line.glAccountId !== b.bankGlAccountId || line.amount !== BigInt(item.amount) || line.clearedTo.length || line.posted)
        throw new SubledgerError("bad_evidence", `statement line ${p.statementTxnId} is not an uncleared receipt of ${item.amount} paise in ${b.bankGlAccountId}`);
      return [{ type: "PaymentItemReturned", data: { batchId: p.batchId, bookId: ctx.book, planId: ctx.planId, itemId: p.itemId, amount: item.amount, journalId: p.journalId,
        statementTxnId: p.statementTxnId, reason: p.reason } }];
    }, tx);
    if (item && this.evidence) await this.evidence.clear(tx, ctx.tenant, { bookId: ctx.book, glAccountId: bank, txnId: p.statementTxnId, txnDate: p.txnDate, journalId: p.journalId, amount: BigInt(item.amount), by: ctx.principal });
    return `payment of ${p.itemId} returned by the bank; the bill is open again`;
  }

  /** A batch never submitted can be voided; once the bank may hold it, only the bank's answer (rejected, settled) ends it. */
  async voidBatch(tenant: string, book: string, principal: string, batchId: string, reason: string) {
    const r = await this.run(tenant, book, principal, "payments.export", async (s) => {
      const b = this.batchOf(s, batchId);
      if (b.status === "voided") return [];
      if (b.status === "settled") throw new SubledgerError("released", `batch ${batchId} is settled: a returned payment is recorded item by item, not voided`);
      if (b.status !== "approved") throw new SubledgerError("with_bank", `batch ${batchId} is ${b.status}: the bank may hold it, so it ends only with the bank's answer (inquire, or record the rejection)`);
      if (b.submissions.length) throw new SubledgerError("with_bank", `batch ${batchId} was submitted before (${b.submissions.at(-1)!.submissionRef}); the bank said it was not received, so submit it again or record its rejection`);
      if (reason.trim().length < 3) throw new SubledgerError("reason_required", "say why the batch is voided", 400);
      return [{ type: "PaymentBatchVoided", data: { batchId, bookId: book, reason: reason.trim() } }];
    });
    return r.state.batches.get(batchId)!;
  }

  async batches(tenant: string, book: string, principal: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    return [...(await this.state(tenant, book)).batches.values()].reverse();
  }

  /** Disputed amounts and reservations, for the operations (no authorization: the ops service checks it). */
  async annotations(tenant: string, book: string) {
    const s = await this.state(tenant, book);
    const disputed = new Map<string, bigint>();
    for (const d of s.disputes.values()) if (d.status === "open") disputed.set(d.itemId, (disputed.get(d.itemId) ?? 0n) + BigInt(d.amount));
    return { state: s, disputed, reserved: reservations(s) };
  }
}

/** Statutory tags whose lines in an item's own journal are its tax (GST charged or claimed, TDS deducted): FIN-AP-02. */
const TAX_TAGS = new Set(["BS.statutory_dues", "BS.statutory_receivables", "BS.current_tax_assets", "BS.current_tax_liabilities"]);
/** The tax lines of the journal that raised an item, so the party balance ties to the invoice and the tax schedules (FIN-AP-02). */
export function taxOf(gl: BookState, journalId: string) {
  const j = gl.journals.get(journalId);
  if (!j) return [];
  return j.lines.filter((l) => TAX_TAGS.has(gl.accounts.get(l.accountId)?.taxonomyTag ?? "")).map((l) => ({ accountId: l.accountId, name: gl.accounts.get(l.accountId)?.name ?? l.accountId, amount: l.amount }));
}

/** Items and parties (`party:<id>`) whose reminders are frozen now (the latest freeze or unfreeze wins). */
export function frozenFor(s: SubledgerState, side: Side): Set<string> {
  const f = new Set<string>();
  for (const n of s.notes) {
    if (n.side !== side || (n.kind !== "freeze_reminders" && n.kind !== "unfreeze_reminders")) continue;
    const key = n.itemId ?? `party:${n.partyId}`;
    if (n.kind === "freeze_reminders") f.add(key); else f.delete(key);
  }
  return f;
}

const rupees = (paise: string) => { const v = BigInt(paise), a = v < 0n ? -v : v; return `${v < 0n ? "-" : ""}${a / 100n}.${String(a % 100n).padStart(2, "0")}`; };
const csv = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
export type { OpenItem, Side, Unapplied };
