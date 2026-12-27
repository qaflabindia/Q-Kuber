/**
 * The Book aggregate: the GL's consistency boundary.
 *
 * decide(state, command) -> events   (pure; throws DomainError when an invariant would break)
 * evolve(state, event)   -> state    (pure; replays history)
 *
 * Invariants: every journal balances in integer paise; accounts exist; control accounts carry
 * a party; required dimensions are present; hard-locked periods reject postings; soft-locked
 * periods accept only owner or controller; every journal extends the book's hash chain.
 */
import {
  CURRENCY_EXPONENT, GENESIS_HASH, bookConfigOf, isLedgerCurrency, canonical, entityTypeOn, fiscalCalendarOf, plannedTransition, isIsoDate, isPrivilegedPrincipal, negateLine, sha256, type Account, type BookConfig, type CommandSignature, type Envelope, type EventData, type Line,
} from "@kuber/contracts";
import type { NewEvent } from "@kuber/eventstore";
import { JournalMap } from "./journals.ts";
import { assertBookCurrency, checkReporting, checkForeignCurrency, checkManualControl, checkNotSuspenseOriginal, checkSuspenseClearing, isSuspense, suspenseLines } from "./controls.ts";

export class DomainError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

export interface JournalRecord {
  lines: Line[]; txnDate: string; narration: string; voucherType: string; provisional: boolean; reversedBy?: string; createdBy: string;
  /** Source that confirmed a provisional journal (JournalConfirmed); the journal is then no longer provisional. */
  confirmedBy?: string;
}

export interface BookState {
  exists: boolean;
  bookId: string;
  entityId: string;
  accounts: Map<string, Account>;
  locks: { periodEnd: string; level: "soft" | "hard" }[];
  /** Journals posted (the journal chain position). */
  seq: number;
  /** Events applied: changes with every journal, account and lock, so it fences the whole aggregate. */
  version: number;
  lastHash: string;
  /**
   * Every journal in posting order. A persistent JournalMap in states built by `evolve` (updates
   * share structure, and it carries balance/provisional indexes); any ReadonlyMap is accepted,
   * e.g. a what-if copy, and readers then fall back to scanning it.
   */
  journals: ReadonlyMap<string, JournalRecord>;
  /** FIN-MDM-01: legal entity, framework, basis, currency, fiscal year, purpose (defaults for older books). */
  config: BookConfig;
  /** FIN-MDM-02: closed accounts (no new ordinary entries; reversals and corrections still post). */
  closed: ReadonlySet<string>;
  /**
   * FIN-CLS-03: period ends with a certified close (PeriodClosed, not reopened). Nothing dated on or
   * before one of them posts, by anyone, until a controlled reopen. Absent on states built before it.
   */
  closes?: readonly { periodEnd: string; closeId: string }[];
}

/** Facts from outside the book that `decide` needs (loaded by the GL before deciding; decide stays pure). */
export interface DecideContext {
  /** Legal entity of each registered party named on the command's lines (FIN-MDM-01/03). Unregistered parties are absent. */
  partyEntities?: ReadonlyMap<string, string>;
}

/** The last day of the book's latest locked or closed period, or null. */
export function latestLockedOrClosed(s: BookState): string | null {
  const ends = [...s.locks.map((l) => l.periodEnd), ...(s.closes ?? []).map((c) => c.periodEnd)].sort();
  return ends.at(-1) ?? null;
}
const addDay = (iso: string) => new Date(Date.parse(`${iso}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** Entity types a business book may switch between when the organisation type changes (each has its own statement titles). */
export const BUSINESS_ENTITY_TYPES: ReadonlySet<string> = new Set(["company", "nonprofit", "government", "freelancer"]);

export const emptyBook = (): BookState => ({
  exists: false, bookId: "", entityId: "", accounts: new Map(), locks: [], seq: 0, version: 0, lastHash: GENESIS_HASH, journals: JournalMap.empty(),
  config: bookConfigOf({ entityId: "", entityType: "", basis: "statutory" }), closed: new Set(), closes: [],
});

/** Set one journal, sharing structure with the previous map (O(log n), not a copy of the book). */
const withJournal = (m: ReadonlyMap<string, JournalRecord>, id: string, j: JournalRecord) =>
  (m instanceof JournalMap ? m : JournalMap.from(m)).with(id, j);

export type BookCommand =
  | { kind: "OpenBook"; bookId: string; entityId: string; entityType: string; basis?: "statutory" | "management" | "tax" | "budget" | "scenario" | "consolidation"; accounts: Account[];
      legalEntityId?: string; framework?: string; fiscalYearStartMonth?: number; purpose?: "personal" | "business"; functionalCurrency?: { code: string; exponent: 2 };
      /** FIN-FX-01: the reporting currency; absent means the functional currency. */
      reportingCurrency?: string }
  | { kind: "AddAccount"; account: Account }
  | { kind: "SetFramework"; framework: string; reason?: string }
  /** FIN-FX-01: report in another currency for journals dated from `from` (after any locked or closed period and the last journal). */
  | { kind: "SetReportingCurrency"; currency: string; from: string; reason?: string }
  | { kind: "SetFiscalYear"; fiscalYearStartMonth: number; reason?: string }
  | { kind: "SetEntityType"; entityType: string; reason?: string }
  | { kind: "PostJournal"; journalId: string; txnDate: string; narration: string; voucherType?: string; lines: Line[];
      provisional?: boolean; policyHashes?: string[]; source?: { stream: string; eventId?: string }; autonomy?: "L0" | "L1" | "L2" | "L3" | "L4" | "human"; confidence?: number;
      /** FIN-GL-04: absent means the book's functional currency; any other currency is refused. */
      currency?: string;
      /** FIN-GL-01: a journal entered by a person (API, ops record); control accounts then need a controlled adjustment. */
      entry?: "manual"; controlledAdjustment?: { reason: string } }
  | { kind: "ReverseJournal"; journalId: string; reversalJournalId: string; reason: string; onDate?: string }
  | { kind: "CorrectJournal"; journalId: string; fromAccount: string; toAccount: string; reversalJournalId: string; newJournalId: string }
  /** Replace a posted journal without mutating history: reversal, replacement, and an edit audit fact. */
  | { kind: "EditJournal"; journalId: string; replacementJournalId: string; reversalJournalId: string; txnDate: string; narration: string;
      voucherType?: string; lines: Line[]; reason: string; controlledAdjustment?: { reason: string } }
  /** `signature`: the person's signature over a directly requested lock (design 16.4), recorded on PeriodLocked. */
  | { kind: "LockPeriod"; periodEnd: string; level: "soft" | "hard"; signature?: CommandSignature }
  /** FIN-CLS-03: record a certified close (modules/close, inside the certify_close plan's commit). */
  | { kind: "ClosePeriod"; periodEnd: string; closeId: string; populationHash: string }
  /** FIN-CLS-04: withdraw a certified close (reopen_period plan). Refused when a hard lock covers the period. */
  | { kind: "ReopenPeriod"; periodEnd: string; closeId: string; reason: string }
  | { kind: "ConfirmJournal"; journalId: string; source: string; basis?: string }
  | { kind: "CloseAccount"; accountId: string; reason: string }
  | { kind: "ChangeAccountControls"; accountId: string; taxonomyTag?: string; requiredDims?: string[]; reason?: string }
  /**
   * FIN-GL-05: clear a suspense item. Reverses the original on `onDate` (not its own date, so earlier
   * periods keep their position) and, with `toAccount`, reposts it with the suspense line(s) moved there.
   */
  | { kind: "ResolveSuspense"; itemId: string; journalId: string; reversalJournalId: string; newJournalId?: string; toAccount?: string;
      partyId?: string; dimensions?: Record<string, string>; onDate: string };


export const evolve = (s: BookState, e: Envelope): BookState => ({ ...apply(s, e), version: e.streamVersion });

function apply(s: BookState, e: Envelope): BookState {
  switch (e.type) {
    case "BookOpened": {
      const d = e.data as EventData<"BookOpened">;
      return { ...s, exists: true, bookId: d.bookId, entityId: d.entityId, accounts: new Map(d.accounts.map((a) => [a.accountId, a])), config: bookConfigOf(d) };
    }
    case "AccountAdded": {
      const d = e.data as EventData<"AccountAdded">;
      const accounts = new Map(s.accounts); accounts.set(d.account.accountId, d.account);
      return { ...s, accounts };
    }
    case "JournalPosted": {
      const d = e.data as EventData<"JournalPosted">;
      const journals = withJournal(s.journals, d.journalId, { lines: d.lines, txnDate: d.txnDate, narration: d.narration, voucherType: d.voucherType,
        provisional: d.provisional, createdBy: e.meta.principal });
      return { ...s, seq: d.seq, lastHash: d.hash, journals };
    }
    case "JournalReversed": {
      const d = e.data as EventData<"JournalReversed">;
      const j = s.journals.get(d.journalId);
      return j ? { ...s, journals: withJournal(s.journals, d.journalId, { ...j, reversedBy: d.reversalJournalId }) } : s;
    }
    case "JournalConfirmed": {
      const d = e.data as EventData<"JournalConfirmed">;
      const j = s.journals.get(d.journalId);
      return j ? { ...s, journals: withJournal(s.journals, d.journalId, { ...j, provisional: false, confirmedBy: d.source }) } : s;
    }
    case "PeriodLocked": {
      const d = e.data as EventData<"PeriodLocked">;
      return { ...s, locks: [...s.locks.filter((l) => !(l.periodEnd === d.periodEnd && l.level === d.level)), { periodEnd: d.periodEnd, level: d.level }] };
    }
    case "PeriodClosed": {
      const d = e.data as EventData<"PeriodClosed">;
      return { ...s, closes: [...(s.closes ?? []).filter((c) => c.periodEnd !== d.periodEnd), { periodEnd: d.periodEnd, closeId: d.closeId }] };
    }
    case "PeriodReopened": {
      const d = e.data as EventData<"PeriodReopened">;
      return { ...s, closes: (s.closes ?? []).filter((c) => c.periodEnd !== d.periodEnd) };
    }
    case "BookReportingCurrencySet": {
      const d = e.data as EventData<"BookReportingCurrencySet">;
      return { ...s, config: { ...s.config, reportingCurrency: d.currency, reportingCurrencyChanges: [...(s.config.reportingCurrencyChanges ?? []), { from: d.from, currency: d.currency, previous: d.previous }] } };
    }
    case "BookFrameworkSet": {
      const d = e.data as EventData<"BookFrameworkSet">;
      return { ...s, config: { ...s.config, framework: d.framework } };
    }
    case "BookFiscalYearSet": {
      const d = e.data as EventData<"BookFiscalYearSet">;
      if (!d.lockedThrough) return { ...s, config: { ...s.config, fiscalYearStartMonth: d.fiscalYearStartMonth, fiscalYearTransitions: [] } };
      const keep = (s.config.fiscalYearTransitions ?? []).filter((t) => t.from <= d.lockedThrough!);
      return { ...s, config: { ...s.config, fiscalYearStartMonth: d.fiscalYearStartMonth,
        fiscalYearTransitions: d.effectiveFrom ? [...keep, { from: d.effectiveFrom, startMonth: d.fiscalYearStartMonth, previous: d.previous }] : keep } };
    }
    case "BookEntityTypeSet": {
      const d = e.data as EventData<"BookEntityTypeSet">;
      if (!d.effectiveFrom) return { ...s, config: { ...s.config, entityType: d.entityType, entityTypeChanges: [] } };
      // Changes not yet reached when this one was made were never locked under: this one replaces them.
      const kept = (s.config.entityTypeChanges ?? []).filter((x) => x.from < d.effectiveFrom!);
      // Back to the type the locked periods already have: only the changes not yet reached are dropped.
      const tail = d.previous === d.entityType ? [] : [{ from: d.effectiveFrom, entityType: d.entityType, previous: d.previous }];
      return { ...s, config: { ...s.config, entityType: d.entityType, entityTypeChanges: [...kept, ...tail] } };
    }
    case "AccountClosed": {
      const d = e.data as EventData<"AccountClosed">;
      return { ...s, closed: new Set([...s.closed, d.accountId]) };
    }
    case "AccountControlsChanged": {
      const d = e.data as EventData<"AccountControlsChanged">;
      const a = s.accounts.get(d.accountId);
      if (!a) return s;
      const accounts = new Map(s.accounts);
      accounts.set(d.accountId, { ...a, ...(d.taxonomyTag !== undefined ? { taxonomyTag: d.taxonomyTag } : {}), ...(d.requiredDims !== undefined ? { requiredDims: d.requiredDims } : {}) });
      return { ...s, accounts };
    }
    default:
      return s;
  }
}

export const fold = (events: Envelope[]) => events.reduce(evolve, emptyBook());

/** The source of the fold (for the snapshot schema fingerprint): any change to it invalidates snapshots. */
export const FOLD_SOURCE = () => [emptyBook, evolve, apply].map(String).join("\n");

export function decide(s: BookState, c: BookCommand, principal: string, ctx: DecideContext = {}): NewEvent[] {
  if (c.kind === "OpenBook") {
    if (s.exists) throw new DomainError("book_exists", `book ${c.bookId} already exists`);
    if (c.fiscalYearStartMonth !== undefined && !(Number.isInteger(c.fiscalYearStartMonth) && c.fiscalYearStartMonth >= 1 && c.fiscalYearStartMonth <= 12))
      throw new DomainError("bad_fiscal_year", "fiscal year start month must be 1 to 12");
    if (c.functionalCurrency && (!isLedgerCurrency(c.functionalCurrency.code) || c.functionalCurrency.exponent !== 2))
      throw new DomainError("bad_currency", `${c.functionalCurrency.code} cannot be a functional currency: the ledger keeps two decimals, so it is one of ${ledgerCurrencies()}`);
    if (c.reportingCurrency && !isLedgerCurrency(c.reportingCurrency))
      throw new DomainError("bad_currency", `${c.reportingCurrency} cannot be a reporting currency: it is one of ${ledgerCurrencies()}`);
    const functional = c.functionalCurrency?.code ?? "INR";
    const cfg = { ...(c.legalEntityId ? { legalEntityId: c.legalEntityId } : {}), ...(c.framework ? { framework: c.framework } : {}),
      ...(c.fiscalYearStartMonth ? { fiscalYearStartMonth: c.fiscalYearStartMonth } : {}), ...(c.purpose ? { purpose: c.purpose } : {}),
      ...(c.functionalCurrency ? { functionalCurrency: c.functionalCurrency } : {}), ...(c.reportingCurrency && c.reportingCurrency !== functional ? { reportingCurrency: c.reportingCurrency } : {}) };
    return [{ type: "BookOpened", data: { bookId: c.bookId, entityId: c.entityId, entityType: c.entityType, basis: c.basis ?? "statutory", currency: functional, accounts: c.accounts, ...cfg } }];
  }
  if (!s.exists) throw new DomainError("no_book", "book does not exist");

  switch (c.kind) {
    case "AddAccount": {
      const a = c.account;
      if (s.accounts.has(a.accountId)) throw new DomainError("account_exists", `account ${a.accountId} already exists`);
      if (a.parentId) {
        const p = s.accounts.get(a.parentId);
        if (!p) throw new DomainError("no_parent", `unknown parent ${a.parentId}`);
        if (s.closed.has(a.parentId)) throw new DomainError("account_closed", `parent ${a.parentId} is closed`);
        if (p.nature !== a.nature) throw new DomainError("nature_mismatch", "a child account must have the same nature as its parent");
        if (!p.isGroupAccount) throw new DomainError("parent_not_group", "choose a group or subgroup as the parent; posting accounts cannot contain children");
      }
      if (a.isGroupAccount && (a.isControl || a.isCashLike || a.isContra || a.subledgerType))
        throw new DomainError("group_account_controls", "a group is non-posting and cannot be a control, cash, contra, or subledger account");
      if (a.subledgerType && !a.isControl) throw new DomainError("subledger_control", "receivable and payable subledgers must be control accounts");
      if (a.subledgerType === "receivable" && a.nature !== "asset") throw new DomainError("subledger_nature", "a receivables control account must have asset nature");
      if (a.subledgerType === "payable" && a.nature !== "liability") throw new DomainError("subledger_nature", "a payables control account must have liability nature");
      return [{ type: "AccountAdded", data: { bookId: s.bookId, account: { ...a, taxonomyTag: a.taxonomyTag ?? (a.parentId ? s.accounts.get(a.parentId)?.taxonomyTag : undefined) } } }];
    }
    case "PostJournal": {
      if (s.journals.has(c.journalId)) return [];                    // idempotent retry
      assertBookCurrency(c.currency, s.config.functionalCurrency.code);
      checkConsolidationVoucher(s, c.voucherType);
      validateJournal(s, c.txnDate, c.lines, principal);
      checkReporting(s, c.txnDate, c.lines);
      checkEntity(s, c.lines, ctx);
      // A control line naming a registered master party is a subledger posting; any other manual
      // control line must be a controlled adjustment (FIN-GL-01 with the FIN-MDM-03 party master).
      if (c.entry === "manual") checkManualControl(s, c.lines, principal, c.controlledAdjustment, ctx.partyEntities);
      checkSuspenseClearing(s, c.lines, c.entry === "manual");
      return [journalEvent(s, s.seq + 1, s.lastHash, c.journalId, c.txnDate, c.narration, c.voucherType ?? "journal", c.lines,
        { provisional: c.provisional ?? false, source: c.source, autonomy: c.autonomy, confidence: c.confidence,
          ...(c.entry === "manual" && c.controlledAdjustment ? { controlledAdjustment: { reason: c.controlledAdjustment.reason } } : {}) })];
    }
    case "ReverseJournal": {
      if (s.journals.has(c.reversalJournalId)) return [];
      return reversal(s, c.journalId, c.reversalJournalId, c.reason, c.onDate, principal).events;
    }
    case "CorrectJournal": {
      if (s.journals.has(c.newJournalId)) return [];
      checkNotSuspenseOriginal(s, c.journalId);
      const orig = s.journals.get(c.journalId);
      if (!orig) throw new DomainError("no_journal", `no journal ${c.journalId}`);
      if (!orig.lines.some((l) => l.accountId === c.fromAccount)) throw new DomainError("no_line", `${c.journalId} has no line on ${c.fromAccount}`);
      if (!s.accounts.has(c.toAccount)) throw new DomainError("no_account", `unknown account ${c.toAccount}`);
      if (s.closed.has(c.toAccount)) throw new DomainError("account_closed", `${c.toAccount} is closed: nothing can be reclassified into it`);
      const r = reversal(s, c.journalId, c.reversalJournalId, `reclassified to ${c.toAccount}`, undefined, principal);
      const lines = orig.lines.map((l) => (l.accountId === c.fromAccount ? { ...l, accountId: c.toAccount } : l));
      // A correction may still touch the original journal's other (possibly since closed) accounts.
      validateJournal(s, orig.txnDate, lines, principal, { historical: new Set(orig.lines.map((l) => l.accountId).filter((id) => id !== c.toAccount)), replaces: c.journalId });
      const repost = journalEvent(s, r.seq + 1, r.hash, c.newJournalId, orig.txnDate, orig.narration, orig.voucherType, lines,
        { provisional: orig.provisional, autonomy: "human" });
      return [...r.events, repost];
    }
    case "EditJournal": {
      if (s.journals.has(c.replacementJournalId)) return [];
      checkConsolidationVoucher(s, c.voucherType);
      const orig = s.journals.get(c.journalId);
      if (!orig) throw new DomainError("no_journal", `no journal ${c.journalId}`);
      if (orig.reversedBy) throw new DomainError("already_reversed", `${c.journalId} is already reversed`);
      const reason = c.reason.trim();
      if (reason.length < 3) throw new DomainError("bad_reason", "an edit reason is required");
      const r = reversal(s, c.journalId, c.reversalJournalId, `edited: ${reason}`, undefined, principal);
      validateJournal(s, c.txnDate, c.lines, principal, { replaces: c.journalId });
      checkReporting(s, c.txnDate, c.lines);
      checkEntity(s, c.lines, ctx);
      if (c.controlledAdjustment) checkManualControl(s, c.lines, principal, c.controlledAdjustment, ctx.partyEntities);
      const repost = journalEvent(s, r.seq + 1, r.hash, c.replacementJournalId, c.txnDate, c.narration, c.voucherType ?? orig.voucherType, c.lines,
        { provisional: orig.provisional, autonomy: "human", replaces: c.journalId,
          ...(c.controlledAdjustment ? { controlledAdjustment: { reason: c.controlledAdjustment.reason } } : {}) });
      return [...r.events, repost, { type: "JournalEdited", data: { bookId: s.bookId, journalId: c.journalId,
        reversalJournalId: c.reversalJournalId, replacementJournalId: c.replacementJournalId, reason } }];
    }
    case "ConfirmJournal": {
      // Confirmation changes no amount, account or date: it records that an authoritative source
      // line evidences the journal, so it is allowed in locked periods and the journal is not rewritten.
      const j = s.journals.get(c.journalId);
      if (!j) throw new DomainError("no_journal", `no journal ${c.journalId}`);
      if (!j.provisional) return [];                                  // idempotent (already confirmed, or never provisional)
      if (j.reversedBy) throw new DomainError("already_reversed", `${c.journalId} is reversed; it cannot be confirmed`);
      return [{ type: "JournalConfirmed", data: { bookId: s.bookId, journalId: c.journalId, source: c.source, ...(c.basis ? { basis: c.basis } : {}) } }];
    }
    case "ResolveSuspense": {
      if (s.journals.has(c.reversalJournalId)) return [];             // idempotent retry
      const orig = s.journals.get(c.journalId);
      if (!orig) throw new DomainError("no_journal", `no journal ${c.journalId}`);
      if (!suspenseLines(s, orig.lines).length) throw new DomainError("not_suspense", `${c.journalId} has no suspense line`);
      if (!isIsoDate(c.onDate)) throw new DomainError("bad_date", `bad resolution date ${c.onDate}`);
      if (c.toAccount !== undefined) {
        if (!s.accounts.has(c.toAccount)) throw new DomainError("no_account", `unknown account ${c.toAccount}`);
        if (isSuspense(s.accounts.get(c.toAccount))) throw new DomainError("suspense_unresolved", "a suspense item cannot be resolved into suspense");
        if (s.closed.has(c.toAccount)) throw new DomainError("account_closed", `${c.toAccount} is closed: a suspense item cannot be resolved into it`);
        if (!c.newJournalId) throw new DomainError("bad_command", "a reclassification needs the replacement journal id");
      }
      const r = reversal(s, c.journalId, c.reversalJournalId, `suspense item ${c.itemId} resolved${c.toAccount ? ` to ${c.toAccount}` : " (reversed)"}`, c.onDate, principal);
      if (c.toAccount === undefined) return r.events;
      const lines = orig.lines.map((l) => (isSuspense(s.accounts.get(l.accountId))
        ? { ...l, accountId: c.toAccount!, ...(c.partyId ? { partyId: c.partyId } : {}), dimensions: { ...(l.dimensions ?? {}), ...(c.dimensions ?? {}) } } : l));
      // the original's other lines (e.g. the bank line) are copied: they may be on a since-closed account
      validateJournal(s, c.onDate, lines, principal, { historical: new Set(orig.lines.map((l) => l.accountId).filter((id) => id !== c.toAccount)), replaces: c.journalId });
      const repost = journalEvent(s, r.seq + 1, r.hash, c.newJournalId!, c.onDate, `Suspense resolved: ${orig.narration}`, orig.voucherType, lines,
        { provisional: false, autonomy: "human", replaces: c.journalId });
      return [...r.events, repost];
    }
    case "LockPeriod": {
      if (!isIsoDate(c.periodEnd)) throw new DomainError("bad_date", `bad period end ${c.periodEnd}`);
      if (!isPrivilegedPrincipal(principal)) throw new DomainError("forbidden", "only a superuser, owner or controller can lock a period");
      return [{ type: "PeriodLocked", data: { bookId: s.bookId, periodEnd: c.periodEnd, level: c.level, ...(c.signature ? { signature: c.signature } : {}) } }];
    }
    case "ClosePeriod": {
      if (!isIsoDate(c.periodEnd)) throw new DomainError("bad_date", `bad period end ${c.periodEnd}`);
      if (!isPrivilegedPrincipal(principal)) throw new DomainError("forbidden", "only a superuser, owner or controller can close a period");
      if (!/^[0-9a-f]{64}$/.test(c.populationHash)) throw new DomainError("bad_command", "a close names the journal population it certified");
      if ((s.closes ?? []).some((x) => x.periodEnd === c.periodEnd && x.closeId === c.closeId)) return [];     // idempotent
      return [{ type: "PeriodClosed", data: { bookId: s.bookId, periodEnd: c.periodEnd, closeId: c.closeId, populationHash: c.populationHash } }];
    }
    case "ReopenPeriod": {
      if (!isPrivilegedPrincipal(principal)) throw new DomainError("forbidden", "only a superuser, owner or controller can reopen a period");
      const cur = (s.closes ?? []).find((x) => x.periodEnd === c.periodEnd);
      if (!cur) throw new DomainError("not_closed", `period ending ${c.periodEnd} has no certified close to reopen`);
      if (cur.closeId !== c.closeId) throw new DomainError("stale_close", `the certified close of ${c.periodEnd} is ${cur.closeId}, not ${c.closeId}`);
      const hard = s.locks.find((l) => l.level === "hard" && l.periodEnd >= c.periodEnd);
      if (hard) throw new DomainError("period_hard_locked", `period ending ${c.periodEnd} is hard-locked (to ${hard.periodEnd}): its journals are immutable; correct it by a restatement in an open period`);
      if (c.reason.trim().length < 3) throw new DomainError("reason_required", "reopening a period needs a reason");
      return [{ type: "PeriodReopened", data: { bookId: s.bookId, periodEnd: c.periodEnd, closeId: c.closeId, reason: c.reason } }];
    }
    case "CloseAccount": {
      if (!isPrivilegedPrincipal(principal)) throw new DomainError("forbidden", "only a superuser, owner or controller can close an account");
      if (!s.accounts.has(c.accountId)) throw new DomainError("no_account", `unknown account ${c.accountId}`);
      if (s.closed.has(c.accountId)) return [];                        // idempotent
      if (!c.reason.trim()) throw new DomainError("reason_required", "closing an account needs a reason");
      const openChild = [...s.accounts.values()].find((a) => a.parentId === c.accountId && !s.closed.has(a.accountId));
      if (openChild) throw new DomainError("open_children", `close ${openChild.accountId} (a child of ${c.accountId}) first`);
      const bal = accountBalance(s, c.accountId);
      if (bal !== 0n) throw new DomainError("account_has_balance", `${c.accountId} has a balance of ${bal} paise: clear it before closing`);
      return [{ type: "AccountClosed", data: { bookId: s.bookId, accountId: c.accountId, reason: c.reason } }];
    }
    case "SetFramework": {
      if (!isPrivilegedPrincipal(principal)) throw new DomainError("forbidden", "only a superuser, owner or controller can set the accounting framework");
      const framework = c.framework.trim();
      if (!framework || framework.length > 60) throw new DomainError("bad_framework", "the accounting framework is a label of 1 to 60 characters");
      if (framework === s.config.framework) return [];
      if (s.locks.length || s.closes?.length) throw new DomainError("period_closed", "a period of this book is locked or closed, so its framework can no longer change: the statement mapping was certified with it");
      return [{ type: "BookFrameworkSet", data: { bookId: s.bookId, framework, previous: s.config.framework, ...(c.reason ? { reason: c.reason } : {}) } }];
    }
    case "SetReportingCurrency": {
      if (!isPrivilegedPrincipal(principal)) throw new DomainError("forbidden", "only a superuser, owner or controller can set the reporting currency");
      if (!isLedgerCurrency(c.currency)) throw new DomainError("bad_currency", `${c.currency} cannot be a reporting currency: it is one of ${ledgerCurrencies()}`);
      if (!isIsoDate(c.from)) throw new DomainError("bad_date", `bad date ${c.from}`);
      if (c.currency === s.config.reportingCurrency) return [];
      const locked = latestLockedOrClosed(s);
      if (locked && c.from <= locked) throw new DomainError("period_closed", `periods to ${locked} are locked or closed: a new reporting currency applies from a later date`);
      let last: string | null = null;
      for (const j of s.journals.values()) if (!last || j.txnDate > last) last = j.txnDate;
      if (last && c.from <= last) throw new DomainError("journals_after", `journals are posted to ${last} in ${s.config.reportingCurrency}: a new reporting currency applies from a later date`);
      return [{ type: "BookReportingCurrencySet", data: { bookId: s.bookId, currency: c.currency, from: c.from, previous: s.config.reportingCurrency, ...(c.reason ? { reason: c.reason } : {}) } }];
    }
    case "SetFiscalYear": {
      if (!isPrivilegedPrincipal(principal)) throw new DomainError("forbidden", "only a superuser, owner or controller can set the fiscal year");
      const m = c.fiscalYearStartMonth;
      if (!Number.isInteger(m) || m < 1 || m > 12) throw new DomainError("bad_fiscal_year", "fiscal year start month must be 1 to 12");
      const lockedThrough = latestLockedOrClosed(s);
      const reason = c.reason ? { reason: c.reason } : {};
      if (!lockedThrough) {
        // Nothing is locked or closed: every year is simply re-cut on the new month.
        if (m === s.config.fiscalYearStartMonth && !s.config.fiscalYearTransitions?.length) return [];
        return [{ type: "BookFiscalYearSet", data: { bookId: s.bookId, fiscalYearStartMonth: m, previous: s.config.fiscalYearStartMonth, ...reason } }];
      }
      // Locked or closed periods keep their year: the new month starts after them, after a shorter transition year.
      const { transition } = plannedTransition(fiscalCalendarOf(s.config), m, lockedThrough);
      if (transition.previous === m) {
        // Back to the month in force at the last locked period: drop changes not yet reached, if any.
        if (m === s.config.fiscalYearStartMonth && !(s.config.fiscalYearTransitions ?? []).some((t) => t.from > lockedThrough)) return [];
        return [{ type: "BookFiscalYearSet", data: { bookId: s.bookId, fiscalYearStartMonth: m, previous: s.config.fiscalYearStartMonth, ...reason, lockedThrough } }];
      }
      const pending = (s.config.fiscalYearTransitions ?? []).filter((t) => t.from > lockedThrough);
      if (pending.length === 1 && pending[0]!.from === transition.from && pending[0]!.startMonth === m) return [];
      return [{ type: "BookFiscalYearSet", data: { bookId: s.bookId, fiscalYearStartMonth: m, previous: transition.previous, ...reason,
        effectiveFrom: transition.from, lockedThrough } }];
    }
    case "SetEntityType": {
      if (!isPrivilegedPrincipal(principal)) throw new DomainError("forbidden", "only a superuser, owner or controller can set the book's entity type");
      const entityType = c.entityType.trim();
      // Saying what a book already is changes nothing, for a personal book too (setup says it again).
      if (entityType === s.config.entityType) return [];
      if (!BUSINESS_ENTITY_TYPES.has(entityType)) throw new DomainError("bad_entity_type", `the entity type is one of ${[...BUSINESS_ENTITY_TYPES].join(", ")}`);
      if (s.config.purpose !== "business") throw new DomainError("bad_entity_type", "a personal book cannot become a business book: open a new book for the organisation");
      const after = latestLockedOrClosed(s);
      if (!after) return [{ type: "BookEntityTypeSet", data: { bookId: s.bookId, entityType, previous: s.config.entityType, ...(c.reason ? { reason: c.reason } : {}) } }];
      // Locked or closed periods keep the layout they were certified with; the new one applies from the next day.
      return [{ type: "BookEntityTypeSet", data: { bookId: s.bookId, entityType, previous: entityTypeOn(s.config, after), ...(c.reason ? { reason: c.reason } : {}),
        effectiveFrom: addDay(after) } }];
    }
    case "ChangeAccountControls": {
      if (!isPrivilegedPrincipal(principal)) throw new DomainError("forbidden", "only a superuser, owner or controller can change account controls");
      const a = s.accounts.get(c.accountId);
      if (!a) throw new DomainError("no_account", `unknown account ${c.accountId}`);
      if (c.taxonomyTag === undefined && c.requiredDims === undefined) return [];
      if (c.taxonomyTag !== undefined && !c.taxonomyTag.trim()) throw new DomainError("bad_mapping", "a statement mapping cannot be empty");
      if (c.taxonomyTag !== undefined && c.taxonomyTag !== a.taxonomyTag && [...s.journals.values()].some((j) => j.lines.some((l) => l.accountId === c.accountId)))
        throw new DomainError("account_mapping_has_history", "this account has posted history; changing its statement mapping would reclassify prior reports. Create a new account and use a dated reclassification for future activity.");
      const dims = c.requiredDims === undefined ? undefined : [...new Set(c.requiredDims.map((d) => d.trim()))];
      if (dims?.some((d) => !d)) throw new DomainError("bad_dimension", "dimension names cannot be empty");
      const same = (c.taxonomyTag === undefined || c.taxonomyTag === a.taxonomyTag) && (dims === undefined || canonical(dims) === canonical(a.requiredDims));
      if (same) return [];
      return [{ type: "AccountControlsChanged", data: { bookId: s.bookId, accountId: c.accountId,
        ...(c.taxonomyTag !== undefined ? { taxonomyTag: c.taxonomyTag } : {}), ...(dims !== undefined ? { requiredDims: dims } : {}),
        previous: { taxonomyTag: a.taxonomyTag ?? null, requiredDims: a.requiredDims }, ...(c.reason ? { reason: c.reason } : {}) } }];
    }
  }
}

/** Balance of one account over all journals (debit positive). */
function accountBalance(s: BookState, accountId: string): bigint {
  const idx = s.journals instanceof JournalMap ? s.journals.balances() : null;
  if (idx) return idx.get(accountId) ?? 0n;
  let b = 0n;
  for (const j of s.journals.values()) for (const l of j.lines) if (l.accountId === accountId) b += BigInt(l.amount);
  return b;
}

/**
 * Two legal entities never share a posting by accident (FIN-MDM-01): a line may not name a
 * registered party of another legal entity, nor carry an entity dimension other than the book's.
 */
export function checkEntity(s: BookState, lines: Line[], ctx: DecideContext) {
  const own = s.config.legalEntityId;
  for (const l of lines) {
    for (const k of ENTITY_DIMENSIONS) {
      const v = l.dimensions?.[k];
      if (v !== undefined && v !== own) throw new DomainError("cross_entity", `line on ${l.accountId} names entity ${v}; this book belongs to ${own}`);
    }
    const pe = l.partyId ? ctx.partyEntities?.get(l.partyId) : undefined;
    if (pe !== undefined && pe !== own) throw new DomainError("cross_entity", `party ${l.partyId} belongs to entity ${pe}; this book belongs to ${own}`);
  }
}
/**
 * FIN-GRP-03: a consolidation book (basis "consolidation") holds only consolidation vouchers
 * (eliminations, NCI, equity accounting), and a consolidation voucher never lands in a local book.
 */
export function checkConsolidationVoucher(s: BookState, voucherType: string | undefined) {
  const consolidation = s.config.basis === "consolidation", voucher = (voucherType ?? "journal") === "consolidation";
  if (consolidation && !voucher) throw new DomainError("consolidation_book", `${s.bookId} is a consolidation book: it accepts only consolidation vouchers from an approved consolidation plan`);
  if (!consolidation && voucher) throw new DomainError("consolidation_book", `consolidation vouchers post only to a consolidation book; ${s.bookId} is a ${s.config.basis} book`);
}
/** Dimension keys that would name a legal entity. The entity is book configuration, never a dimension. */
const ENTITY_DIMENSIONS = ["entity", "legalEntity", "legal_entity"];

function reversal(s: BookState, journalId: string, reversalJournalId: string, reason: string, onDate: string | undefined, principal: string) {
  const j = s.journals.get(journalId);
  if (!j) throw new DomainError("no_journal", `no journal ${journalId}`);
  if (j.reversedBy) throw new DomainError("already_reversed", `${journalId} is already reversed`);
  const lines = j.lines.map(negateLine);
  const date = onDate ?? j.txnDate;
  validateJournal(s, date, lines, principal, { historical: new Set(j.lines.map((l) => l.accountId)) });
  const posted = journalEvent(s, s.seq + 1, s.lastHash, reversalJournalId, date, `Reversal of ${journalId}: ${reason}`, j.voucherType, lines,
    { provisional: false, reverses: journalId, autonomy: "human" });
  const data = posted.data as EventData<"JournalPosted">;
  return {
    events: [posted, { type: "JournalReversed", data: { bookId: s.bookId, journalId, reversalJournalId, reason } } as NewEvent],
    seq: data.seq, hash: data.hash,
  };
}

/** FIN-FX-02: the rate's provenance, in a fixed order, only the fields present (older lines have none). */
const rateRef = (r: { rateId?: string; rateType?: string; rateDate?: string; rateSource?: string }) =>
  ({ ...(r.rateId ? { rateId: r.rateId } : {}), ...(r.rateType ? { rateType: r.rateType } : {}), ...(r.rateDate ? { rateDate: r.rateDate } : {}), ...(r.rateSource ? { rateSource: r.rateSource } : {}) });
const ledgerCurrencies = () => Object.keys(CURRENCY_EXPONENT).filter(isLedgerCurrency).join(", ");

function journalEvent(s: BookState, seq: number, prevHash: string, journalId: string, txnDate: string, narration: string,
                      voucherType: string, lines: Line[], extra: Partial<EventData<"JournalPosted">>): NewEvent<"JournalPosted"> {
  // normalise exactly as the stored event will look, so the hash is reproducible from storage
  const norm = lines.map((l) => ({ accountId: l.accountId, amount: BigInt(l.amount).toString(),
    ...(l.partyId ? { partyId: l.partyId } : {}), dimensions: { ...(l.dimensions ?? {}) },
    ...(l.fx ? { fx: { currency: l.fx.currency, amount: BigInt(l.fx.amount).toString(), ...(l.fx.rate ? { rate: l.fx.rate } : {}), kind: l.fx.kind, ...rateRef(l.fx) } } : {}),
    ...(l.reporting ? { reporting: { currency: l.reporting.currency, amount: BigInt(l.reporting.amount).toString(), rate: l.reporting.rate, ...rateRef(l.reporting) } } : {}) }));
  const body = { journalId, seq, txnDate, narration, voucherType, lines: norm, provisional: extra.provisional ?? false, reverses: extra.reverses };
  const hash = sha256(prevHash + canonical(body));
  return { type: "JournalPosted", data: { bookId: s.bookId, ...body, ...extra, provisional: body.provisional, prevHash, hash } as EventData<"JournalPosted"> };
}

/**
 * `opts.historical`: accounts whose lines are copied from an earlier journal (a reversal or the
 * untouched lines of a correction). They may post to a closed account and are not re-checked for
 * dimensions made mandatory later; everything else is validated as a new entry.
 */
export function validateJournal(s: BookState, txnDate: string, lines: Line[], principal: string, opts: { historical?: ReadonlySet<string>; replaces?: string } = {}) {
  if (lines.length < 2) throw new DomainError("too_few_lines", "a journal needs at least two lines");
  let total = 0n;
  for (const l of lines) {
    const amt = BigInt(l.amount);
    if (amt === 0n) throw new DomainError("zero_line", "zero-amount lines are not allowed");
    total += amt;
    const a = s.accounts.get(l.accountId);
    if (!a) throw new DomainError("no_account", `unknown account ${l.accountId}`);
    if (a.isGroupAccount) throw new DomainError("group_not_postable", `${l.accountId} is a reporting group and cannot receive journal entries`);
    if (s.closed?.has(l.accountId) && !opts.historical?.has(l.accountId))
      throw new DomainError("account_closed", `${l.accountId} is closed: only reversals and corrections of earlier journals may post to it`);
    if (a.isControl && !l.partyId) throw new DomainError("control_needs_party", `${l.accountId} is a control account: every line needs a party`);
    // Lines copied from an earlier journal (reversal, correction) keep the dimensions they were posted with.
    const missing = opts.historical?.has(l.accountId) ? [] : a.requiredDims.filter((d) => !((l.dimensions ?? {})[d] ?? "").trim());
    if (missing.length) throw new DomainError("missing_dimensions", `${l.accountId} requires dimensions ${missing.join(", ")}`);
  }
  if (total !== 0n) throw new DomainError("unbalanced", `journal does not balance: debits minus credits = ${total} paise`);
  if (!isIsoDate(txnDate)) throw new DomainError("bad_date", `bad transaction date ${txnDate}`);
  checkBillReferences(s, lines, opts.historical);
  checkDocumentNumbers(s, txnDate, lines, opts);
  checkForeignCurrency(s, txnDate, lines, opts.historical);
  for (const lock of s.locks) {
    if (txnDate > lock.periodEnd) continue;
    if (lock.level === "hard") throw new DomainError("period_hard_locked", `period ending ${lock.periodEnd} is hard-locked`);
    if (!isPrivilegedPrincipal(principal)) throw new DomainError("period_soft_locked", `period ending ${lock.periodEnd} is soft-locked; only a superuser, owner or controller may post`);
  }
  // FIN-CLS-03: a certified close refuses everyone (a racing backdated post cannot land in a closed period).
  for (const c of s.closes ?? []) {
    if (txnDate <= c.periodEnd) throw new DomainError("period_closed", `period ending ${c.periodEnd} is closed and certified; reopen it with an approved reopen_period plan before posting into it`);
  }
}

/** Line dimension naming the bill (invoice) a settlement line on a control account is against: bill-wise allocation (ROLE-06). */
export const BILL_DIM = "bill";

/**
 * Bill-wise references (ROLE-06): a control-account line carrying `bill` settles that journal's own
 * line for the same account and party, from the other side, and never beyond what is still open on
 * it. Lines copied from an earlier journal (a reversal or correction) keep their reference unchecked:
 * reversing a settlement re-opens its bill.
 */
function checkBillReferences(s: BookState, lines: Line[], historical?: ReadonlySet<string>) {
  const refs = lines.filter((l) => l.dimensions?.[BILL_DIM] && !historical?.has(l.accountId));
  if (!refs.length) return;
  for (const key of new Set(refs.map((l) => `${l.accountId}|${l.partyId ?? ""}|${l.dimensions![BILL_DIM]}`))) {
    const [accountId, partyId, bill] = key.split("|") as [string, string, string];
    if (!s.accounts.get(accountId)?.isControl) throw new DomainError("bad_bill", `${accountId} is not a control account: only party balances are settled bill-wise`);
    const inv = s.journals.get(bill);
    if (inv?.reversedBy) throw new DomainError("bad_bill", `${bill} is reversed or replaced; it cannot receive settlements`);
    const own = inv ? inv.lines.filter((x) => x.accountId === accountId && (x.partyId ?? "") === partyId && !x.dimensions?.[BILL_DIM]) : [];
    // FIN-GL-04: a bill in a foreign currency is settled, and its open amount kept, in that currency.
    const cur = own.find((x) => x.fx?.kind === "transaction")?.fx?.currency;
    const mine = refs.filter((l) => `${l.accountId}|${l.partyId ?? ""}|${l.dimensions![BILL_DIM]}` === key);
    if (cur && mine.some((l) => l.fx?.currency !== cur)) throw new DomainError("bad_bill", `${bill} is a ${cur} bill: it is settled with its ${cur} amount on the line`);
    const val = (x: Line) => (cur ? (x.fx?.currency === cur ? BigInt(x.fx.amount) : 0n) : BigInt(x.amount));
    const billAmt = own.reduce((a, x) => a + val(x), 0n);
    if (billAmt === 0n) throw new DomainError("bad_bill", `${bill} is not a bill of ${partyId} on ${accountId} in this book`);
    const now = mine.reduce((a, l) => a + val(l), 0n);
    if ((now > 0n) === (billAmt > 0n)) throw new DomainError("bad_bill", `a settlement of ${bill} goes on the other side of ${accountId}`);
    let settled = 0n;
    for (const j of s.journals.values()) for (const x of j.lines)
      if (x.accountId === accountId && (x.partyId ?? "") === partyId && x.dimensions?.[BILL_DIM] === bill) settled += val(x);
    const open = billAmt + settled;                                   // what is still open on the bill (same sign as the bill)
    if ((billAmt > 0n ? open + now < 0n : open + now > 0n))
      throw new DomainError("over_allocated", `${bill} has ${open < 0n ? -open : open} ${cur ? `${cur} minor units` : "paise"} open; this settles ${now < 0n ? -now : now}`);
  }
}

/** Line dimension carrying the counterparty's own document number (supplier bill or our invoice number) on a control-account line (FIN-AP-01, FIN-REV-03). */
export const DOC_DIM = "doc";
/** Line dimension carrying a bill's contractual due date (YYYY-MM-DD) when it differs from the party's credit terms (FIN-AP-03). */
export const DUE_DIM = "due";

/**
 * A document number as compared for duplicates: case, spaces and separators ignored, and leading zeros of each run
 * of digits dropped, so "INV/2026/0042", "inv-2026-42" and "INV 2026 42" are one number (FIN-AP-01).
 */
export const normalizeDocNo = (doc: string) =>
  doc.toUpperCase().replace(/\d+/g, (d) => d.replace(/^0+(?=\d)/, "")).replace(/[^A-Z0-9]+/g, "");

const daysApart = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;

/**
 * FIN-AP-01: one liability per document. A control-account line that raises an item (no `bill` reference) and carries the
 * party's document number may not repeat a live item of the same party, account side and normalised number dated within a
 * year of it (an invoice number is unique within a financial year, so a supplier may reuse it in a later year). A reversed
 * item no longer counts, and a correction does not collide with the journal it replaces.
 */
function checkDocumentNumbers(s: BookState, txnDate: string, lines: Line[], opts: { historical?: ReadonlySet<string>; replaces?: string }) {
  const raising = lines.filter((l) => l.dimensions?.[DOC_DIM] && !l.dimensions?.[BILL_DIM] && !opts.historical?.has(l.accountId) && s.accounts.get(l.accountId)?.isControl);
  if (!raising.length) return;
  for (const l of raising) {
    const due = l.dimensions?.[DUE_DIM];
    if (due !== undefined && !isIsoDate(due)) throw new DomainError("bad_due_date", `the due date ${due} is not a date (YYYY-MM-DD)`);
    const key = normalizeDocNo(l.dimensions![DOC_DIM]!);
    if (!key) throw new DomainError("bad_document_number", "a document number needs at least one letter or digit");
    const side = BigInt(l.amount) > 0n;
    for (const [id, j] of s.journals) {
      if (j.reversedBy || id === opts.replaces || daysApart(j.txnDate, txnDate) > 365) continue;
      const hit = j.lines.find((x) => x.accountId === l.accountId && (x.partyId ?? "") === (l.partyId ?? "") && !x.dimensions?.[BILL_DIM]
        && x.dimensions?.[DOC_DIM] && (BigInt(x.amount) > 0n) === side && normalizeDocNo(x.dimensions[DOC_DIM]!) === key);
      if (hit) throw new DomainError("duplicate_document", `${l.partyId ?? "this party"}'s document ${l.dimensions![DOC_DIM]} is already in the books as ${id} (${j.txnDate}, document ${hit.dimensions![DOC_DIM]}): the same document is one liability or receivable, however it arrived`);
    }
  }
}

/** Recompute the chain from events (continuing from hash `from`). Returns the first broken journal, or null if intact. */
export function verifyChain(events: Envelope[], from: string = GENESIS_HASH): string | null {
  let prev = from;
  for (const e of events) {
    if (e.type !== "JournalPosted") continue;
    const d = e.data as EventData<"JournalPosted">;
    const body = { journalId: d.journalId, seq: d.seq, txnDate: d.txnDate, narration: d.narration, voucherType: d.voucherType,
      lines: d.lines, provisional: d.provisional, reverses: d.reverses };
    if (d.prevHash !== prev || sha256(prev + canonical(body)) !== d.hash) return d.journalId;
    prev = d.hash;
  }
  return null;
}
