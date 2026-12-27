/**
 * Event and command contracts shared by every module. Zod schemas are the single
 * source of truth; JSON Schema for the Python workers is generated from them.
 *
 * Rules: events are facts in the past tense and never change. Adding a field is a
 * compatible change; renaming or removing one needs a new schemaVersion plus an upcaster.
 */
import { z } from "zod";
import { VALUATION } from "./valuation.ts";
import { PremiumFeatures } from "./premium.ts";
import { isIsoDate } from "./dates.ts";
export { isIsoDate } from "./dates.ts";
import { MinorString } from "./money.ts";

export const Id = z.string().min(1).max(200).regex(/^[A-Za-z0-9_.:@+\-]+$/);
/**
 * A real calendar date, YYYY-MM-DD. The shape alone is not enough: "2026-02-31" would be kept as
 * text by the ledger but normalised to 2026-03-03 by PostgreSQL, so the two would disagree on the
 * period (F08). Every date that enters the system passes through this.
 */
export const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD").refine(isIsoDate, "not a real calendar date");
/**
 * Principal prefixes (role model v2, design 6.3): the roles, the legacy aliases kept in sealed
 * history (owner, approver, preparer, member), agents and system actors.
 */
export const PRINCIPAL_PREFIXES = ["superuser", "admin", "system_owner", "controller", "treasurer", "staff", "auditor", "customer", "supplier",
  "investor", "guest", "owner", "approver", "preparer", "member", "agent", "system"] as const;
export const Principal = z.string().regex(new RegExp(`^(${PRINCIPAL_PREFIXES.join("|")}):[\\w.@\\-]+$`));
/** Legacy principal prefixes and the role their memberships became (role model v2). */
export const ROLE_ALIASES: Readonly<Record<string, string>> = { owner: "superuser", approver: "superuser", preparer: "staff", member: "staff" };
/** The deterministic policy engine, recorded as checker of agent-made items that policy clears (L3/L4). Never a language model. */
export const POLICY_CHECKER = "agent:policy";
/** The role a principal stands for: its prefix, or the role a legacy prefix maps to (`owner:laksh` → superuser). */
export const principalRole = (principal: string): string => {
  if (principal === POLICY_CHECKER) return "agent_checker";
  const p = principal.slice(0, Math.max(principal.indexOf(":"), 0));
  return ROLE_ALIASES[p] ?? p;
};
/** Superusers and controllers: controlled adjustments, soft-locked periods and account controls (FIN-GL-01, FIN-MDM-02). */
export const isPrivilegedPrincipal = (principal: string) => { const r = principalRole(principal); return r === "superuser" || r === "controller"; };
export const AutonomyLevel = z.enum(["L0", "L1", "L2", "L3", "L4"]);
export const Nature = z.enum(["asset", "liability", "equity", "income", "expense"]);
export const Trust = z.enum(["authoritative", "provisional", "user"]);

/**
 * FIN-GL-04: the foreign-currency side of a line on a monetary account. `amount` is in the currency's minor
 * units with the line's sign. The ledger checks each kind:
 *   transaction  a document in the currency (an invoice, a bill, a receipt into a foreign account): the line's
 *                paise are exactly `amount` at `rate`
 *   settlement   part or all of a position leaves (a receipt against a dollar invoice): the line's paise are the
 *                position's carrying value of `amount` (no rate: the difference to what was received is an
 *                exchange gain or loss on another line)
 *   revaluation  the position is restated at `rate` at a period end: `amount` is 0, the line's paise are the change
 * A position is one (account, party, currency); its paise and foreign amount reach zero together.
 */
/**
 * FIN-FX-02: where a line's rate came from in the tenant's rates table, kept on the line so it is never recomputed:
 * the rate's id (two ids joined by "+" for a cross rate through a pivot currency), its type, the date it was quoted
 * for (on or before the transaction date) and its source.
 */
export const RateRef = {
  rateId: z.string().min(1).max(200).optional(),
  rateType: z.enum(["spot", "average", "closing"]).optional(),
  rateDate: IsoDate.optional(),
  rateSource: z.string().min(1).max(200).optional(),
};
const RateText = z.string().regex(/^\d{1,9}(\.\d{1,10})?$/);
export const LineFx = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  amount: MinorString,
  rate: RateText.optional(),
  kind: z.enum(["transaction", "settlement", "revaluation"]),
  ...RateRef,
});
export type LineFx = z.infer<typeof LineFx>;
/**
 * FIN-FX-02: the line in the book's reporting currency: `amount` (two decimals, same sign as the line) is the line's
 * functional amount at `rate` (reporting currency per unit of functional currency) from the rates table on the
 * transaction date. A journal's reporting amounts balance (any rounding difference sits on its largest line).
 */
export const LineReporting = z.object({ currency: z.string().regex(/^[A-Z]{3}$/), amount: MinorString, rate: RateText, ...RateRef });
export type LineReporting = z.infer<typeof LineReporting>;

export const Line = z.object({
  accountId: Id,
  amount: MinorString,                 // paise; debit positive, credit negative
  partyId: Id.optional(),
  dimensions: z.record(z.string(), z.string()).default({}),
  fx: LineFx.optional(),
  reporting: LineReporting.optional(),
});
export type Line = z.infer<typeof Line>;

/** The opposite of a line (a reversal's line): its amount, foreign amount and reporting amount change sign; the rates stay. */
export const negateLine = <L extends Line>(l: L): L =>
  ({ ...l, amount: (-BigInt(l.amount)).toString(), ...(l.fx ? { fx: { ...l.fx, amount: (-BigInt(l.fx.amount)).toString() } } : {}),
    ...(l.reporting ? { reporting: { ...l.reporting, amount: (-BigInt(l.reporting.amount)).toString() } } : {}) });

export const Account = z.object({
  accountId: Id,
  name: z.string().min(1),
  nature: Nature,
  parentId: Id.optional(),
  /** A non-posting node in the chart. Group nodes may be nested to any depth for management reporting. */
  isGroupAccount: z.boolean().default(false),
  /** A posting account whose normal balance offsets its nature (for example accumulated depreciation). */
  isContra: z.boolean().default(false),
  /** Party subledger carried by this control account. */
  subledgerType: z.enum(["receivable", "payable"]).optional(),
  isControl: z.boolean().default(false),
  isCashLike: z.boolean().default(false),
  taxonomyTag: z.string().optional(),
  requiredDims: z.array(z.string()).default([]),
});
export type Account = z.infer<typeof Account>;

/** Metadata carried by every event (the envelope). */
export const Meta = z.object({
  tenantId: Id,
  cellId: z.string().default("local"),
  correlationId: z.string().uuid(),
  causationId: z.string().uuid().optional(),
  principal: Principal,
  occurredAt: z.string(),
  commandId: z.string().optional(),
  policyIds: z.array(z.string()).optional(),
  /** Unused: meta is not sealed. Signed commands carry their assertion in the (sealed) event data: see CommandSignature. */
  signature: z.string().optional(),
});
export type Meta = z.infer<typeof Meta>;

// ------------------------------------------------------------------ Signed commands (design 14.4, 16.4)
/**
 * High-risk commands a person signs on their device: the WebAuthn challenge is the SHA-256 of the
 * canonical `CommandDigestInputs` (tenant, book, action, subject, subject hash, principal, a
 * single-use server nonce and its expiry, and the hash of the summary the person was shown).
 */
export const SIGNED_ACTIONS = ["plan.commit", "plan.approve", "draft.approve", "journal.ratify", "period.lock",
  // FIN-MIG-02: a superuser signs the parallel-run comparison and the cut-over (go-live) decision.
  "migration.golive"] as const;
export type SignedAction = (typeof SIGNED_ACTIONS)[number];
const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const B64u = z.string().regex(/^[A-Za-z0-9_-]*$/).max(20_000);
export const CommandDigestInputs = z.object({
  v: z.literal(1), tenant: z.string().min(1), book: z.string().min(1), action: z.enum(SIGNED_ACTIONS),
  subject: z.string().min(1), subjectHash: Hex64, principal: Principal, nonce: z.string().min(16).max(64), expiresAt: z.string(),
  summaryHash: Hex64,
});
export type CommandDigestInputs = z.infer<typeof CommandDigestInputs>;
/** What the person was shown before signing, rendered from the command itself. Amounts are paise. */
export const CommandSummary = z.object({
  action: z.enum(SIGNED_ACTIONS), title: z.string(), book: z.string(),
  amountPaise: z.string().regex(/^\d+$/).nullable(),
  payees: z.array(z.object({ partyId: z.string(), name: z.string().nullable() })),
  accounts: z.array(z.object({ accountId: z.string(), name: z.string(), debitPaise: z.string(), creditPaise: z.string() })),
  periods: z.array(z.object({ periodEnd: z.string(), level: z.string() })),
  lines: z.array(z.string()),
});
export type CommandSummary = z.infer<typeof CommandSummary>;
export const CommandSignature = z.discriminatedUnion("kind", [
  /** A user-verified passkey assertion over the command digest, verifiable offline against the stored public key. */
  z.object({
    kind: z.literal("webauthn"), digest: Hex64, inputs: CommandDigestInputs, summary: CommandSummary,
    credentialId: B64u, authenticatorData: B64u, clientDataJSON: B64u, signature: B64u, userHandle: B64u.optional(),
    rpId: z.string(), origin: z.string(), verifiedAt: z.string(),
  }),
  /** DEVELOPMENT SIGN-IN ONLY: a member without a passkey confirmed with the `su` freshness claim. Not a signature. */
  z.object({ kind: z.literal("dev-step-up"), note: z.string(), stepUpAt: z.number(), principal: Principal }),
]);
export type CommandSignature = z.infer<typeof CommandSignature>;

// ------------------------------------------------------------------ Book configuration (FIN-MDM-01)
export const BookPurpose = z.enum(["personal", "business"]);
/** FIN-FX-01: the currency the book's ledger is kept in; two decimals (see isLedgerCurrency). */
export const FunctionalCurrency = z.object({ code: z.string().regex(/^[A-Z]{3}$/), exponent: z.literal(2) });
const BookConfigFields = {
  /** The legal (reporting) entity the book belongs to: not a branch and not a dimension. */
  legalEntityId: Id.optional(),
  /** Accounting framework label, e.g. "Ind AS", "AS (ICAI)", "ITR"; free text, "unspecified" by default. */
  framework: z.string().min(1).max(60).optional(),
  functionalCurrency: FunctionalCurrency.optional(),
  /** FIN-FX-01: the currency the book reports in; absent means its functional currency. */
  reportingCurrency: z.string().regex(/^[A-Z]{3}$/).optional(),
  /** Month the fiscal year starts (1 = January, 4 = April). */
  fiscalYearStartMonth: z.number().int().min(1).max(12).optional(),
  purpose: BookPurpose.optional(),
};
export interface BookConfig {
  legalEntityId: string; entityType: string; basis: string; framework: string;
  functionalCurrency: { code: string; exponent: 2 }; fiscalYearStartMonth: number; purpose: "personal" | "business";
  /** FIN-FX-01: the reporting (presentation) currency; lines carry their amount in it when it is not the functional currency. */
  reportingCurrency: string;
  /** FIN-FX-01: earlier reporting currencies: journals dated before `from` were posted with `previous`. */
  reportingCurrencyChanges?: { from: string; currency: string; previous: string }[];
  /** ORG-01: changes of start month made after periods were locked or closed (see fiscal-calendar.ts). */
  fiscalYearTransitions?: { from: string; startMonth: number; previous: number }[];
  /** ORG-01: changes of entity type made after periods were locked or closed; periods ending before `from` keep `previous`. */
  entityTypeChanges?: { from: string; entityType: string; previous: string }[];
}
/** FIN-FX-01: the reporting currency in force for a journal dated `iso`. */
export function reportingCurrencyOn(c: Pick<BookConfig, "reportingCurrency" | "reportingCurrencyChanges">, iso: string): string {
  const next = (c.reportingCurrencyChanges ?? []).find((x) => x.from > iso);
  return next ? next.previous : c.reportingCurrency;
}
/** The entity type a book's statements use for a period ending on `iso` (ORG-01). */
export function entityTypeOn(c: Pick<BookConfig, "entityType" | "entityTypeChanges">, iso: string): string {
  const ch = c.entityTypeChanges ?? [];
  const next = ch.find((x) => x.from > iso);
  return next ? next.previous : c.entityType;
}
const PERSONAL_ENTITY_TYPES = new Set(["individual", "household"]);
/** Configuration of a book from its BookOpened data, applying the defaults for books opened before FIN-MDM-01. */
export function bookConfigOf(d: { entityId: string; entityType: string; basis: string; legalEntityId?: string; framework?: string;
  functionalCurrency?: { code: string; exponent: 2 }; reportingCurrency?: string; fiscalYearStartMonth?: number; purpose?: "personal" | "business" }): BookConfig {
  const functional = d.functionalCurrency ?? { code: "INR", exponent: 2 as const };
  return {
    legalEntityId: d.legalEntityId ?? d.entityId, entityType: d.entityType, basis: d.basis, framework: d.framework ?? "unspecified",
    functionalCurrency: functional, reportingCurrency: d.reportingCurrency ?? functional.code, fiscalYearStartMonth: d.fiscalYearStartMonth ?? 4,
    purpose: d.purpose ?? (PERSONAL_ENTITY_TYPES.has(d.entityType) ? "personal" : "business"),
  };
}

// ------------------------------------------------------------------ GL events
export const GL = {
  ManagedCentreConfigured: z.object({requestHash:Hex64,bookId:Id,kind:z.enum(["cost","profit"]),code:Id,name:z.string().min(1).max(200),parent:Id.nullable(),owner:z.string().min(1).max(200),activeFrom:IsoDate,activeTo:IsoDate.nullable(),revision:z.number().int().positive(),reason:z.string().min(3).max(1000)}),
  BookOpened: z.object({
    bookId: Id, entityId: Id, entityType: z.string(),
    /** "consolidation": a group's consolidation book (FIN-GRP-03), holding only eliminations; never statutory. */
    basis: z.enum(["statutory", "management", "tax", "budget", "scenario", "consolidation"]),
    /** The functional currency's code (INR for books opened before FIN-FX-01). */
    currency: z.string().regex(/^[A-Z]{3}$/), accounts: z.array(Account),
    // FIN-MDM-01 book configuration. Optional: books opened before these existed replay with the
    // defaults in BOOK_DEFAULTS (legal entity = entityId, INR/2, April fiscal year, framework
    // "unspecified", purpose from the entity type).
    ...BookConfigFields,
  }),
  AccountAdded: z.object({ bookId: Id, account: Account }),
  /** FIN-MDM-01: the book's accounting framework label changed. Allowed only while no period is locked or closed, because a closed period freezes the statement mapping it was certified under. */
  BookFrameworkSet: z.object({ bookId: Id, framework: z.string().min(1).max(60), previous: z.string(), reason: z.string().optional() }),
  /** FIN-FX-01: the book reports in `currency` for journals dated from `from` on; earlier journals keep the reporting amounts they were posted with. */
  BookReportingCurrencySet: z.object({ bookId: Id, currency: z.string().regex(/^[A-Z]{3}$/), from: IsoDate, previous: z.string(), reason: z.string().optional() }),
  /** ORG-01: the month the book's fiscal year starts changed (organisation settings). Allowed only while no period is locked or closed: a locked or closed period was cut on the old year. */
  BookFiscalYearSet: z.object({ bookId: Id, fiscalYearStartMonth: z.number().int().min(1).max(12), previous: z.number().int().min(1).max(12), reason: z.string().optional(),
    /** Set when a period was locked or closed: transitions after `lockedThrough` are replaced, and the new start month takes effect from `effectiveFrom` (a transition year ends the day before); no `effectiveFrom` means a return to the month already in force there. */
    effectiveFrom: IsoDate.optional(), lockedThrough: IsoDate.optional() }),
  /** ORG-01: the book's entity type (which decides statement titles and layout, e.g. income and expenditure for a not-for-profit) changed with the organisation type. Same lock rule; never between a personal and a business book. */
  BookEntityTypeSet: z.object({ bookId: Id, entityType: z.string().min(1), previous: z.string(), reason: z.string().optional(),
    /** Set when a period was locked or closed: statements for periods ending before this date keep the previous layout. */
    effectiveFrom: IsoDate.optional() }),
  JournalPosted: z.object({
    bookId: Id, journalId: Id, seq: z.number().int().positive(),
    txnDate: IsoDate, narration: z.string(), voucherType: z.string(),
    lines: z.array(Line).min(2),
    provisional: z.boolean().default(false),
    reverses: Id.optional(),
    source: z.object({ stream: z.string(), eventId: z.string().uuid().optional() }).optional(),
    autonomy: z.union([AutonomyLevel, z.literal("human")]).optional(),
    confidence: z.number().min(0).max(1).optional(),
    prevHash: z.string().length(64), hash: z.string().length(64),
    /** FIN-GL-05: the journal a suspense resolution replaces (the original; `reverses` is on the reversal). */
    replaces: Id.optional(),
    /** FIN-GL-01: a manual entry to a control account, allowed only as a controlled adjustment by an owner or controller. */
    controlledAdjustment: z.object({ reason: z.string().min(1) }).optional(),
  }),
  JournalReversed: z.object({ bookId: Id, journalId: Id, reversalJournalId: Id, reason: z.string() }),
  /** A posted transaction was changed through an immutable reversal plus replacement. The original is never rewritten. */
  JournalEdited: z.object({ bookId: Id, journalId: Id, reversalJournalId: Id, replacementJournalId: Id, reason: z.string().min(3) }),
  /**
   * A provisional journal was matched to an authoritative source line (bank statement). The
   * original JournalPosted is not rewritten; state and read models stop treating it as provisional.
   */
  JournalConfirmed: z.object({ bookId: Id, journalId: Id, source: z.string(), basis: z.string().optional() }),
  PostingRejected: z.object({ bookId: Id, requestId: Id, reason: z.string(), source: z.string().optional() }),
  /** `signature`: a lock asked for directly (POST …/locks) is a signed command (design 16.4); a close plan's signature is on its PlanApproved. */
  PeriodLocked: z.object({ bookId: Id, periodEnd: IsoDate, level: z.enum(["soft", "hard"]), signature: CommandSignature.optional() }),
  /**
   * FIN-CLS-03: a certified close of the period (modules/close). Nothing dated on or before
   * `periodEnd` posts afterwards, by anyone, until a controlled reopen (PeriodReopened).
   * `populationHash`: the journal population the close certified (journals dated up to periodEnd).
   */
  PeriodClosed: z.object({ bookId: Id, periodEnd: IsoDate, closeId: Id, populationHash: z.string().length(64) }),
  /** FIN-CLS-04: a certified (soft) close withdrawn by an approved reopen plan. Hard locks are never reopened. */
  PeriodReopened: z.object({ bookId: Id, periodEnd: IsoDate, closeId: Id, reason: z.string().min(3) }),
  /** FIN-MDM-02: no new ordinary entries; reversals and corrections of earlier journals still post. */
  AccountClosed: z.object({ bookId: Id, accountId: Id, reason: z.string().min(1) }),
  /**
   * FIN-MDM-02: an account's statement mapping or mandatory dimensions changed. The previous values
   * are recorded, so the history of the chart is the event stream (nothing is overwritten).
   */
  AccountControlsChanged: z.object({ bookId: Id, accountId: Id, taxonomyTag: z.string().min(1).optional(), requiredDims: z.array(z.string().min(1)).optional(),
    previous: z.object({ taxonomyTag: z.string().nullable(), requiredDims: z.array(z.string()) }), reason: z.string().optional() }),
} as const;

// ------------------------------------------------------------------ Party master (FIN-MDM-03)
/** Beneficiary bank details. Sealed at rest in events and in the party projection. */
export const BankDetails = z.object({
  accountNumber: z.string().regex(/^[0-9]{6,20}$/, "account number: 6 to 20 digits"),
  ifsc: z.string().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, "not an IFSC code"),
  holderName: z.string().min(1).max(200),
});
export type BankDetails = z.infer<typeof BankDetails>;
export const PartyTerms = z.object({ creditDays: z.number().int().min(0).max(3650), msme: z.boolean().optional() });
export const TaxStatus = z.object({
  gstin: z.string().regex(/^[0-9]{2}[A-Z0-9]{10}[0-9A-Z]{3}$/, "not a GSTIN").optional(),
  pan: z.string().regex(/^[A-Z]{5}[0-9]{4}[A-Z]$/, "not a PAN").optional(),
  gstRegistered: z.boolean(), tdsSection: z.string().optional(),
});
export const PartyKind = z.enum(["vendor", "customer", "both"]);
export const PARTY = {
  /** A counterparty of one legal entity. Identity, terms and tax status are effective-dated from `effectiveFrom`. */
  PartyRegistered: z.object({ partyId: Id, entityId: Id, kind: PartyKind, name: z.string().min(1).max(200), effectiveFrom: IsoDate,
    terms: PartyTerms.optional(), taxStatus: TaxStatus.optional() }),
  /** New identity, terms or tax status from `effectiveFrom`; earlier versions stay in force for earlier dates. */
  PartyDetailsChanged: z.object({ partyId: Id, effectiveFrom: IsoDate, name: z.string().min(1).max(200).optional(),
    terms: PartyTerms.optional(), taxStatus: TaxStatus.optional() }),
  /** Maker: new beneficiary bank details requested. Payments to the party are held until released (POL-501). */
  BankChangeRequested: z.object({ partyId: Id, changeId: Id, effectiveFrom: IsoDate, bank: BankDetails,
    /** Keyed blind index of the account (no plaintext): finds shared identifiers across parties. */
    accountIdx: z.string(), source: z.string().max(500).optional() }),
  /** Checker: out-of-band verification recorded by a different person from the maker. */
  BankChangeVerified: z.object({ partyId: Id, changeId: Id, method: z.enum(["call_back", "penny_drop", "name_match", "document"]), reference: z.string().min(1).max(200) }),
  /** Fresh approval after verification: the new details are in force and the hold lifts. */
  BankChangeReleased: z.object({ partyId: Id, changeId: Id }),
  BankChangeRejected: z.object({ partyId: Id, changeId: Id, reason: z.string().min(1) }),
  /** Two parties share an identifier (the same bank account): a person reviews; parties are never merged. */
  PartyReviewRaised: z.object({ reviewId: Id, partyId: Id, otherPartyId: Id, reason: z.enum(["shared_bank_account"]) }),
} as const;

// ------------------------------------------------------------------ Channels events
export const RawTxn = z.object({
  txnDate: IsoDate, amount: MinorString, direction: z.enum(["in", "out"]),
  narration: z.string(), instrument: Id, reference: z.string().optional(),
  counterpartyHint: z.string().optional(), purposeHint: z.string().optional(),
  /** Running balance after this line, when the source provides one (signed paise; negative = overdrawn). */
  balance: MinorString.optional(),
  /** 1-based data row in the source file (row lineage for evidence). */
  sourceRow: z.number().int().positive().optional(),
});
export type RawTxn = z.infer<typeof RawTxn>;

export const CHANNELS = {
  SignalReceived: z.object({ signalId: Id, bookId: Id, channel: z.string(), trust: Trust, contentHash: z.string(), lines: z.number().int(),
    /** Disposition of every source row: rows = accepted + duplicates + skipped. */
    rows: z.number().int().optional(), accepted: z.number().int().optional(), duplicates: z.number().int().optional(),
    skipped: z.number().int().optional(),
    /** sha256 of the retained original bytes (channels.signals), and the parser that read them. */
    originalHash: z.string().optional(), parser: z.string().optional(),
    controls: z.object({
      status: z.enum(["reconciled", "unverifiable", "mismatch"]),
      debits: MinorString, credits: MinorString, opening: MinorString.optional(), closing: MinorString.optional(),
      problems: z.array(z.string()),
    }).optional(),
  }),
  TransactionExtracted: z.object({ txnId: Id, signalId: Id, bookId: Id, trust: Trust, channel: z.string(), txn: RawTxn }),
} as const;

// ------------------------------------------------------------------ Document understanding (design 13.10)
/** One line of an extracted document (invoice, bill, credit/debit note): not yet a ledger `Line`. */
export const ExtractedLine = z.object({
  description: z.string(), quantity: z.string().optional(), rate: MinorString.optional(),
  amount: MinorString, taxRate: z.number().optional(),
});
export type ExtractedLine = z.infer<typeof ExtractedLine>;
/** The extraction model's answer for one document, before validation. Every field it read carries a confidence in `fieldConfidence`. */
export const DocumentReadingIssue = z.enum(["unclear_entry", "incomplete_bill", "multiple_bills", "unsupported_currency"]);
export const ExtractedDocument = z.object({
  readingIssues: z.array(DocumentReadingIssue).optional(),
  documentType: z.enum(["purchase_bill", "sales_invoice", "income_receipt", "expense_bill", "receipt", "payment", "bank_challan", "remittance_challan", "cheque", "purchase_return", "sales_return", "grn", "tax_certificate", "other"]),
  vendor: z.object({ name: z.string(), gstin: z.string().optional() }).optional(),
  docNumber: z.string().optional(), docDate: IsoDate.optional(),
  /** Direction is required for ambiguous raw forms such as cheques and generic receipts. */
  direction: z.enum(["in", "out"]).optional(),
  instrumentAccount: z.string().optional(),
  paymentMethod: z.string().optional(), reference: z.string().optional(),
  challanNumber: z.string().optional(), chequeNumber: z.string().optional(),
  lines: z.array(ExtractedLine), taxableValue: MinorString.optional(),
  cgst: MinorString.optional(), sgst: MinorString.optional(), igst: MinorString.optional(), total: MinorString,
  fieldConfidence: z.record(z.string(), z.number()),
});
export type ExtractedDocument = z.infer<typeof ExtractedDocument>;
export const DocumentValidation = z.object({ label: z.string(), ok: z.boolean(), blocking: z.boolean(), detail: z.string().optional() });
export type DocumentValidation = z.infer<typeof DocumentValidation>;
export const DOCUMENTS = {
  /** The upload itself, kept sealed (channels.documents), before anything is read from it. */
  DocumentReceived: z.object({ transcription: ExtractedDocument.optional(), docId: Id, bookId: Id, contentHash: z.string(), contentType: z.string(), byteLength: z.number().int(), filename: z.string().optional() }),
} as const;

// ------------------------------------------------------------------ decision reasons (context integrity: never captured)
/**
 * Why a person rejected or corrected what the agent (or a plan) proposed, as codes plus optional
 * text, so the decision can be learned from and audited instead of living only in someone's head.
 * Required above the SoD (approval) limit and for policy-autonomous items (postings the agent made
 * under L3/L4, plans policy cleared for an agent); optional below the limit. Events recorded before
 * it was added carry only the free-text reason, or none.
 */
export const DECISION_REASON_CODES = [
  "wrong_account",        // classified or planned to the wrong account
  "wrong_amount",         // amount, tax or split is wrong
  "wrong_party",          // counterparty is wrong or unknown
  "wrong_period",         // date or period is wrong
  "duplicate",            // already recorded elsewhere
  "not_business",         // personal, or not this book's transaction
  "missing_evidence",     // no invoice, receipt or approval behind it
  "policy_breach",        // a policy or limit forbids it as proposed
  "suspected_fraud",      // looks irregular: escalate
  "superseded",           // replaced by a newer proposal or simulation
  "stale",                // the books changed; no longer what would happen
  "not_needed",           // withdrawn: nothing to do
  "other",                // explained in the text
] as const;
export const DecisionReasonCode = z.enum(DECISION_REASON_CODES);
export const DecisionReason = z.object({
  codes: z.array(DecisionReasonCode).min(1).max(6),
  text: z.string().trim().max(500).optional(),
}).refine((r) => !r.codes.includes("other") || (r.text ?? "").length >= 3, { message: "code \"other\" needs a text explaining it" });
export type DecisionReason = z.infer<typeof DecisionReason>;
/** A decision reason as one line of text (the legacy free-text field). */
export const reasonText = (r: DecisionReason) => `${r.codes.join(", ")}${r.text ? `: ${r.text}` : ""}`;

// ------------------------------------------------------------------ Agent events
export const Decision = z.object({
  policyIds: z.array(z.string()), policyHashes: z.array(z.string().length(64)).optional(), level: AutonomyLevel,
  action: z.enum(["inform", "draft", "await_approval", "post_then_ratify", "post"]),
  approver: z.string(), reasons: z.array(z.string()),
});
export type Decision = z.infer<typeof Decision>;

export const AGENT = {
  PartyResolved: z.object({ txnId: Id, partyId: Id, partyName: z.string(), isNew: z.boolean() }),
  ProvisionalConfirmed: z.object({ txnId: Id, journalId: Id, bookId: Id.optional(),
    /** Why the lines match: a shared reference, a shared counterparty, or a person linked them. */
    basis: z.enum(["reference", "counterparty", "user"]).optional() }),
  /** A statement line could be (or could not be told apart from) a provisional entry: a person decides. */
  MatchReviewQueued: z.object({ txnId: Id, reviewId: Id, bookId: Id, candidates: z.array(Id), reason: z.string(),
    /** FIN-CASH-02 (registered bank accounts): what a person is asked to decide; absent on earlier reviews ("match"). */
    kind: z.enum(["match", "fee", "return", "partial"]).optional() }),
  /**
   * FIN-CASH-02: a statement line of a registered bank account settles book entries on that account
   * (legs: journal and the signed amount of its bank line cleared by this statement line; the legs
   * sum to the line's signed amount). One-to-one, one-to-many, a partial settlement, a settlement
   * net of a separately posted fee, or a return linked to the entry it returns.
   */
  SettlementMatched: z.object({ txnId: Id, bookId: Id, instrument: Id,
    kind: z.enum(["one_to_one", "one_to_many", "partial", "fee", "return", "transfer"]),
    basis: z.enum(["reference", "counterparty", "user", "own_account"]),
    legs: z.array(z.object({ journalId: Id, amount: MinorString })).min(1) }),
  /** `journalId` null: the line is a different transaction and is processed as new. */
  MatchReviewResolved: z.object({ reviewId: Id, txnId: Id, journalId: Id.nullable() }),
  TransactionClassified: z.object({ txnId: Id, accountId: Id, confidence: z.number(), source: z.string() }),
  /** `on`: the agent's decision date (selects the policies in force); absent on events recorded before it was added. */
  PolicyDecisionMade: z.object({ txnId: Id, decision: Decision, on: IsoDate.optional(), executionHold:z.string().optional(),
    /** What the decision was computed from (F16): with the stored policy versions, the decision can be reproduced. */
    inputs: z.looseObject({ eventCode: z.string(), on: IsoDate }).optional() }),
  PostingRequested: z.object({
    requestId: Id, bookId: Id, txnDate: IsoDate, narration: z.string(), voucherType: z.string(),
    lines: z.array(Line).min(2), provisional: z.boolean(), autonomy: z.union([AutonomyLevel, z.literal("human")]),
    confidence: z.number().optional(), sourceStream: z.string(), policyHashes:z.array(z.string().regex(/^[0-9a-f]{64}$/)).optional(),
    /** Role model v2: the checker of a posting policy cleared for L3/L4, the policy engine (agent:policy), distinct from the maker. */
    checker: Principal.optional(),
  }),
  DraftQueued: z.object({ txnId: Id, draftId: Id, bookId: Id, status: z.enum(["queued", "awaiting_approval"]),
    proposal: z.object({ txnDate: IsoDate, narration: z.string(), voucherType: z.string(), lines: z.array(Line), provisional: z.boolean() }),
    accountId: Id, confidence: z.number(), partyName: z.string().optional(), amount: MinorString, direction: z.enum(["in", "out"]) }),
  /** `signature`: approving a draft above the approval limit over HTTP is a signed command. */
  DraftApproved: z.object({ draftId: Id, accountId: Id, signature: CommandSignature.optional(),
    /** Approved to another account than the agent proposed (a correction of the draft): why. Absent on earlier events and on unchanged approvals. */
    correction: DecisionReason.optional() }),
  /** `structured`: the reason as codes (required above the SoD limit); absent on events recorded before it was added. */
  DraftRejected: z.object({ draftId: Id, reason: z.string(), structured: DecisionReason.optional() }),
  /** The extraction model's structured answer plus Q-Kuber's own deterministic validation of it (design 13.10), a judgement the agent makes — never posted on a failed validation. */
  DocumentExtracted: z.object({ docId: Id, bookId: Id, trust: Trust, extraction: ExtractedDocument, overallConfidence: z.number(),
    modelVersion: z.string().optional(), validation: z.array(DocumentValidation) }),
  /** A document-extracted draft (design 13.10): N lines, not the single-account shape DraftQueued uses (agent/documents.ts). */
  DocumentDraftQueued: z.object({ draftId: Id, docId: Id, bookId: Id, documentType: z.string(), overallConfidence: z.number() }),
  DocumentDraftApproved: z.object({ draftId: Id, lines: z.array(Line) }),
  DocumentDraftRejected: z.object({ draftId: Id, reason: z.string() }),
  RatificationRequested: z.object({ requestId: Id, dueBy: IsoDate }),
  /** `signature`: ratifying an automatic posting above the approval limit is a signed command. */
  Ratified: z.object({ journalId: Id, signature: CommandSignature.optional() }),
  /** `reason`: why (required for policy-autonomous postings and above the SoD limit); absent on events recorded before it was added. */
  CorrectionRequested: z.object({ requestId: Id, bookId: Id, journalId: Id, fromAccount: Id, toAccount: Id, reason: DecisionReason.optional() }),
  RuleLearned: z.object({ pattern: z.string(), accountId: Id }),
  AutonomyLimited: z.object({ key: z.string(), maxLevel: AutonomyLevel, until: IsoDate, reason: z.string() }),
  /** FIN-GL-05: an amount posted to suspense is an item-level case until it is resolved. */
  SuspenseItemOpened: z.object({ itemId: Id, bookId: Id, journalId: Id, amount: MinorString, openedOn: IsoDate, source: z.string(), owner: z.string().nullable() }),
  SuspenseItemAssigned: z.object({ itemId: Id, owner: z.string() }),
  /** Resolution links the original, its reversal and the replacement (null when the item was only reversed). */
  SuspenseItemResolved: z.object({ itemId: Id, bookId: Id, journalId: Id, reversalJournalId: Id, replacementJournalId: Id.nullable(),
    toAccount: Id.nullable(), resolvedOn: IsoDate, note: z.string().optional() }),
  /**
   * TAGOF TOL-05, AGT-07, Domain 14: one copilot turn, appended to `<tenant>/agent-turns/<book>`.
   * Inputs and outputs are recorded as SHA-256 hashes, never as text, so personal data in a question
   * or a tool result is not duplicated here; the event is sealed and chained like every other.
   */
  InstanceActionProposed:z.object({requestId:Id,operation:z.enum(['start','stop','restart','exec']),service:z.string(),command:z.string().nullable(),reason:z.string(),containerId:z.string(),requestedBy:Principal,expiresAt:z.string(),planHash:Hex64}),
  InstanceActionDecided:z.object({requestId:Id,planHash:Hex64,approve:z.boolean(),decidedBy:Principal,confirmation:z.enum(['passkey-step-up','denial'])}),
  CapabilityComponentReleased: z.object({previousDigest:Hex64.nullable().default(null),requestId:Id,bookId:Id,capabilityId:z.enum(['cost-centres','profit-centres']),digest:Hex64,commit:Hex64.or(z.string().regex(/^[a-f0-9]{40}$/)),contractHash:Hex64,releasedBy:Principal}),
  CapabilityComponentRolledBack: z.object({requestId:Id,bookId:Id,capabilityId:z.enum(['cost-centres','profit-centres']),digest:Hex64,restoredDigest:Hex64.nullable(),restoredCommit:z.string().nullable().optional(),restoredContractHash:Hex64.nullable().optional(),restoredRequestId:Id.nullable().optional(),reason:z.string().min(3),rolledBackBy:Principal}),
  CapabilityDevelopmentRequested: z.object({requestId:Id,bookId:Id,capabilityId:z.enum(['cost-centres','profit-centres']),title:z.string().max(200),contract:z.string().max(10000),contractHash:Hex64,requestedBy:Principal}),
  CapabilityDevelopmentDecided: z.object({requestId:Id,bookId:Id,contractHash:Hex64,approve:z.boolean(),decidedBy:Principal}),
  OrchestratorTaskChanged: z.object({taskId:z.string().uuid(),bookId:Id,status:z.enum(['not_started','queued','running','waiting','blocked','completed','failed','cancelled'])}),
  // AGT-19: a hand-off from the agent (for a person) to another role; the text is sealed in agent.handoffs.
  AgentHandOffChanged: z.object({handOffId:z.string().uuid(),bookId:Id,toRole:z.string().max(40),status:z.enum(['open','done','declined']),by:Principal}),
  // AGT-12/AGT-19: agent memory written, confirmed or forgotten; the text is sealed in agent.memory.
  AgentChangeChanged: z.object({changeId:z.string().uuid(),bookId:Id,status:z.enum(['proposed','released','rejected','withdrawn']),diffSha:z.string().regex(/^[0-9a-f]{64}$/),tree:z.string().regex(/^[0-9a-f]{40,64}$/),by:Principal}),
  // AGT-29: a message on a task's shared thread (a person's, or the agent's question or reply); the text is sealed in agent.task_messages.
  AgentTaskMessagePosted: z.object({taskId:z.string().uuid(),bookId:Id,seq:z.number().int().positive(),kind:z.enum(['person','agent']),owner:Principal,by:Principal}),
  AgentMemoryChanged: z.object({memoryId:z.string().uuid(),bookId:Id,scope:z.enum(['person','book']),status:z.enum(['active','proposed','forgotten']),by:Principal}),
  // AGT-32..36 learning from experience: examples, optimise runs, compiled programs and agent-written skills. Ids, hashes and
  // statuses only; example and skill text and compiled content are sealed in their agent.* tables.
  AgentLearningExampleChanged: z.object({exampleId:z.string().uuid(),program:z.enum(['next_step','compose','classify']),source:z.enum(['repair','rating','failure','manual']),status:z.enum(['candidate','accepted','rejected']),by:Principal}),
  AgentEvolutionRunChanged: z.object({runId:z.string().uuid(),program:z.enum(['next_step','compose','classify']),status:z.enum(['queued','running','succeeded','failed','cancelled']),trigger:z.enum(['person','schedule']),by:Principal}),
  AgentProgramArtifactChanged: z.object({artifactId:Id,program:z.enum(['next_step','compose','classify']),version:z.number().int().positive(),sha256:Hex64,status:z.enum(['candidate','blocked','active','superseded','rejected','rolled_back']),runId:z.string().uuid().nullable(),reason:z.string().max(500).optional(),by:Principal}),
  AgentWorkspaceSkillChanged: z.object({skillId:Id,version:z.number().int().positive(),digest:Hex64,status:z.enum(['proposed','approved','rejected','superseded']),by:Principal}),
  AgentEvolutionSettingsChanged: z.object({schedule:z.enum(['off','weekly']),minNewExamples:z.number().int().positive(),by:Principal}),
  /**
   * GASTI TOOL_INVOCATION (LENS design): a governed tool call committed before it runs. Appended by the core
   * (never by the model) after authorization and before dispatch; irreversible calls wait for its ledger receipt.
   */
  AgentToolInvoked: z.object({ turnId: z.string().uuid(), bookId: Id, tool: z.string().max(100), inputHash: Hex64,
    reversibility: z.enum(["none", "simulation", "sandbox", "reversible", "irreversible"]), onBehalfOf: Principal,
    mode: z.enum(["supervised", "autonomous"]), taskId: z.string().uuid().optional(),
    /** ZTE: the decision that permitted this call and its assurance tier (the receipt's risk comes from it, not the tool name). */
    zteRequestId: z.string().uuid().optional(), contractDigest: Hex64.optional(), policyVersion: z.string().max(40).optional(), risk: z.enum(["R0", "R1", "R2", "R3", "R4"]).optional() }),
  /** GASTI AGENT_SPAWNED (agent-agent): an orchestrated task handed part of its work to a subtask agent. */
  AgentSubtaskSpawned: z.object({ taskId: z.string().uuid(), parentTaskId: z.string().uuid(), bookId: Id, depth: z.number().int().positive(),
    inputHash: Hex64, title: z.string().max(200), by: Principal }),
  /**
   * ZTE (Zero Trust Execution): the policy decision on one execution contract, the Permit predicate's checks (Auth, Scope, Ctx,
   * Pre, LogReady) and the result. The guard (apps/core/src/zte/guard.ts) writes it on the agent turn's own GASTI chain
   * (`<tenant>/agent-turn/<turnId>`), before the tool runs, for every action it mediates: so the decision sits next to the
   * TOOL_INVOCATION receipt it allowed or the breach it found. Digests only: the arguments are inside `contractDigest`.
   * The read and journal pilots (10 to 12 Dec 2026) wrote it on `<tenant>/zte/<book>/<requestId>`; those stay readable.
   */
  ZteDecisionRecorded: z.object({ requestId: z.string().uuid(), bookId: Id,
    operation: z.enum(["account_net_movement", "account_line_count", "journal_post", "tool_call"]), risk: z.enum(["R0", "R1", "R2", "R3", "R4"]),
    policyVersion: z.string().max(40), contractDigest: Hex64, workload: z.string().max(200), principal: Principal,
    evaluation: z.record(z.string(), z.enum(["passed", "failed", "not_applicable", "not_evaluated", "pending"])).optional(),
    checks: z.object({ auth: z.boolean(), scope: z.boolean(), ctx: z.boolean(), pre: z.boolean(), logReady: z.boolean() }),
    decision: z.enum(["permit", "deny", "escalate"]),
    reason: z.enum(["permitted", "agent_principal", "unauthorised", "planner_unavailable", "proposal_mismatch", "expired",
      "mandate_invalid", "scope_exceeded", "budget_exhausted", "stale_precondition", "invariant_failed", "operation_not_covered",
      // the guard (zte-guard/1)
      "approved", "identity_mismatch", "not_registered", "switched_off", "halted", "rate_limited", "untrusted_context",
      "needs_person", "plan_mismatch", "evidence_unavailable"]),
    expiresAt: z.string().datetime(),
    /** Journal posting: the mandate the agent acted under and the amount reserved against its budget. */
    mandateId: Id.optional(), amountMinor: MinorString.optional(),
    /** The tool the agent proposed. */
    tool: z.string().max(100).optional(),
    /** The guard: the turn and task the action belongs to, where it came from, and whom the agent acted for. */
    turnId: z.string().uuid().optional(), taskId: z.string().uuid().optional(), channel: z.enum(["copilot", "mcp", "capture"]).optional(),
    onBehalfOf: Principal.optional(),
    /** The action without its request id (tenant, book, person, tool, arguments): what a person's approval is bound to. */
    actionDigest: Hex64.optional(),
    /** Why, in words (never the arguments or any reply text). */
    detail: z.string().max(300).optional(),
    /** false: the guard was flag-only, so a deny or escalate here is what it would have done; the action was not stopped. */
    enforced: z.literal(false).optional() }),
  /**
   * ZTE: a potential breach the guard found and stopped, on the same chain as the decision and the agent's receipts. The
   * person the agent acted for is notified (kind zte_alert). Recorded for: an action outside the agent's identity, authority
   * or the register; a write after untrusted instructions the person did not ask about; evidence that could not be written
   * before an action that needed it; and the same denied action tried again and again.
   */
  ZteBreachFlagged: z.object({ requestId: z.string().uuid(), bookId: Id, turnId: z.string().uuid(), taskId: z.string().uuid().optional(),
    channel: z.enum(["copilot", "mcp", "capture"]), tool: z.string().max(100), principal: Principal, onBehalfOf: Principal,
    check: z.enum(["auth", "scope", "ctx", "pre", "logReady", "repeat", "outcome"]),
    reason: z.enum(["identity_mismatch", "unauthorised", "not_registered", "untrusted_context", "evidence_unavailable", "scope_exceeded", "repeated", "outcome_unknown", "outcome_mismatch"]),
    severity: z.enum(["HIGH", "CRITICAL"]), risk: z.enum(["R0", "R1", "R2", "R3", "R4"]), stopped: z.enum(["denied", "escalated", "held", "flagged"]),
    attempts: z.number().int().positive(), contractDigest: Hex64, policyVersion: z.string().max(40), detail: z.string().max(300) }),
  /**
   * ZTE: a person's answer to an escalated action, on the chain of the turn that asked. An approval is bound to the exact
   * action (its actionDigest), holds until expiresAt and is used once: a changed action needs a new answer.
   */
  ZteEscalationAnswered: z.object({ requestId: z.string().uuid(), bookId: Id, turnId: z.string().uuid(), tool: z.string().max(100),
    actionDigest: Hex64, approve: z.boolean(), by: Principal, reason: z.string().min(3).max(500), expiresAt: z.string().datetime() }),
  /** The approved action ran: the approval is spent. */
  ZteApprovalUsed: z.object({ requestId: z.string().uuid(), approvalRequestId: z.string().uuid(), bookId: Id, actionDigest: Hex64,
    turnId: z.string().uuid() }),
  /**
   * ZTE acceptance (Accept = Match ∧ Verify ∧ EvidenceOK): an independent verifier re-derives the result from the book's journal
   * events rather than the projection the query read. Only an accepted result is released; rejected and unknown are withheld.
   */
  ZteOutcomeRecorded: z.object({ requestId: z.string().uuid(), bookId: Id, contractDigest: Hex64,
    turnId: z.string().uuid().optional(), taskId: z.string().uuid().optional(), onBehalfOf: Principal.optional(),
    tool: z.string().max(100).optional(), policyVersion: z.string().max(40).optional(),
    state: z.enum(["accepted", "rejected", "unknown"]), resultDigest: Hex64.nullable(),
    verifier: z.object({ id: z.string().max(80), version: z.string().max(40) }),
    reason: z.enum(["match", "mismatch", "projection_behind", "verifier_budget", "interrupted", "unverified", "execution_error"]),
    /** Journal posting: the resource receipt the verifier read back from the book (committed in the same transaction). */
    receipt: z.object({ eventId: z.string().uuid(), journalId: Id, streamVersion: z.number().int().positive(), journalHash: Hex64 }).optional() }),
  /**
   * ZTE journal-posting pilot: a person (holding journal.post, after a fresh passkey step-up) gives one agent narrowly scoped,
   * expiring authority to post journals in one book: named accounts only, a per-journal limit and a cumulative budget, in minor
   * units. Stream `<tenant>/zte-mandate/<book>/<mandateId>`. The agent cannot widen it; a larger journal needs a new mandate.
   */
  ZteMandateGranted: z.object({ mandateId: z.string().uuid(), bookId: Id, grantee: Principal, grantor: Principal,
    accounts: z.array(Id).min(1).max(50), maxJournalMinor: MinorString, budgetMinor: MinorString, expiresAt: z.string().datetime(),
    policyVersion: z.string().max(40) }),
  /** Budget consumed, appended in the transaction that commits the journal (under the book's lock). */
  ZteMandateUsed: z.object({ mandateId: z.string().uuid(), bookId: Id, requestId: z.string().uuid(), journalId: Id, amountMinor: MinorString }),
  ZteMandateRevoked: z.object({ mandateId: z.string().uuid(), bookId: Id, reason: z.string().min(3).max(500), by: Principal }),
  /** P8 recovery: a committed ZTE journal compensated by a reversal journal, on the request's own stream. */
  ZteRecoveryRecorded: z.object({ requestId: z.string().uuid(), bookId: Id, action: z.literal("reversed"), journalId: Id, reversalJournalId: Id,
    reason: z.string().min(3).max(500), by: Principal }),
  AgentTurnRecorded: z.object({
    turnId: Id, bookId: Id, sessionHash: Hex64.nullable(), principal: Principal, onBehalfOf: Principal,
    engine: z.string().max(200),
    /** GASTI: the orchestrated task the turn ran for (autonomous work). */
    taskId: z.string().uuid().optional(),
    prompt: z.object({ id: z.string(), version: z.string(), hash: Hex64 }),
    /** Compiled DSPy programs and routing policies the turn ran with (id, version, hash). */
    artifacts: z.array(z.object({ id: z.string(), version: z.string(), hash: Hex64 })).default([]),
    input: z.object({ ok: z.boolean(), category: z.enum(["in_scope", "out_of_scope", "injection", "empty", "too_long"]).optional(), reason: z.string().max(500).optional() }),
    inputHash: Hex64,
    accountingContext:z.object({from:IsoDate,to:IsoDate,postingDate:IsoDate}).optional(),
    /** AGT-26 context manifest: what the model saw at each step (counts and hashes only). */
    manifest: z.object({
      conversation: z.object({ conversationId: z.string().uuid(), verbatimTurns: z.number().int().nonnegative(), summarisedTurns: z.number().int().nonnegative(), summaryChars: z.number().int().nonnegative() }).optional(),
      history: z.number().int().nonnegative(), memoryItems: z.number().int().nonnegative(), threadMessages: z.number().int().nonnegative().optional(),
      tier: z.enum(["small", "standard", "large"]).optional(),
      check: z.object({ tier: z.enum(["small", "standard", "large"]), model: z.string().max(120).optional(), steps: z.number().int().nonnegative() }).optional(),
      steps: z.array(z.object({ step: z.number().int().positive(), prompt: z.string().max(120), mandateHash: z.string().max(64), tools: z.number().int().nonnegative(), toolsHash: z.string().max(64),
        priorSteps: z.number().int().nonnegative(), compactedCalls: z.number().int().nonnegative(), evidence: z.number().int().nonnegative(), chars: z.number().int().nonnegative(), model: z.string().max(120).optional() })).max(60),
    }).optional(),
    tools: z.array(z.object({ tool: z.string().max(100), inputHash: Hex64, outputHash: Hex64, ok: z.boolean(),
      reversibility: z.enum(["none", "simulation", "sandbox", "reversible", "irreversible"]), flags: z.array(z.string().max(200)), ms: z.number().nonnegative(),
      planId: Id.optional() })),
    planIds: z.array(Id),
    /** GEN-01: ungrounded figures as hashes (the figures are output fragments). */
    grounding: z.object({ ok: z.boolean(), ungrounded: z.number().int().nonnegative(), ungroundedHashes: z.array(Hex64) }),
    outcome: z.enum(["answered", "refused", "error", "halted"]),
    steps: z.number().int().nonnegative(), tokensIn: z.number().int().nonnegative().optional(), tokensOut: z.number().int().nonnegative().optional(),
    ms: z.number().nonnegative(),
    /** Derived at record time: tool denials, injection flags, TOL-07 anomalies, HITL bypass (must be false). */
    toolDenials: z.number().int().nonnegative(), injectionFlags: z.number().int().nonnegative(),
    anomalies: z.array(z.string().max(200)), hitlBypass: z.boolean(),
  }),
  /**
   * Dream-RSI (design 7.2): an owner-approved autonomy tuning now governs this book and action type.
   * Appended in the same transaction as the tuning row the agent's decisions read, after the
   * approval (DreamProposalApproved). `tuning` holds thresholds only; no personal data.
   */
  /**
   * A standing business rule a person stated in chat, captured as a POL-900 policy change note that
   * a person accepted for drafting (committed propose_policy_change plan). The policy registry is
   * files: the note is the recorded proposal; the policy file changes only through POL-900.
   */
  PolicyChangeNoteRecorded: z.object({ noteId: Id, bookId: Id, statement: z.string().min(3).max(1000), event: z.string().max(100).nullable(),
    noteHash: z.string().length(64), requestedBy: Principal.nullable() }),
  AutonomyTuningApplied: z.object({ bookId: Id, actionType: z.enum(["receipt", "payment"]), proposalId: Id,
    tuning: z.object({ l3MinConfidence: z.number(), l4MinConfidence: z.number().nullable(), relaxAfterAcceptances: z.number().int(),
      accuracyFloor: z.number(), amountCeilingPaise: z.number().int(), newCounterpartyKnownAfter: z.number().int(), amountZLimit: z.number().nullable() }),
    previous: z.record(z.string(), z.unknown()).nullable() }),
} as const;

// ------------------------------------------------------------------ Ops events
export const OPS = {
  /** GASTI MAKER_SUBMISSION: a plan was prepared for a decision (by a person or an agent), with its hash. */
  PlanProposed: z.object({ planId: Id, bookId: Id, op: z.string(), hash: z.string().length(64), preparedBy: Principal,
    onBehalfOf: Principal.optional(), gate: z.enum(["policy", "human"]), needsPerson: z.boolean() }),
  /** A principal committed exactly this plan hash; recorded before its actions run (section 13.7). */
  PlanApproved: z.object({
    planId: Id, bookId: Id, op: z.string(), hash: z.string().length(64), basisSeq: z.number().int().nonnegative(),
    basisVersion: z.number().int().nonnegative().optional(),
    gate: z.enum(["policy", "human"]), needsPerson: z.boolean(), actions: z.number().int().nonnegative(),
    preparedBy: Principal,
    policy: z.object({ ids: z.array(z.string()), hashes:z.array(z.string().regex(/^[0-9a-f]{64}$/)).optional(), level: AutonomyLevel, approver: z.string(), reasons: z.array(z.string()) }).nullable(),
    /** FIN-MDM-04: the person whose recorded approval this execution carries out (their authority re-checked now). */
    approvedBy: Principal.optional(),
    /** Design 14.4/16.4: the committer's signature over this command (step-up-class plans), verified and stored in the same transaction. */
    signature: CommandSignature.optional(),
    /**
     * Role model v2: whose check let this commit happen. A person (the committer or the recorded
     * approver), or `agent:policy` when an agent committed because policy cleared it (L3/L4). Never
     * the maker, never a language model.
     */
    checker: Principal.optional(),
  }),
  /** FIN-MDM-04: a person approved exactly this plan hash; someone may execute it later (authority re-checked then). */
  PlanApprovalRecorded: z.object({ planId: Id, bookId: Id, hash: z.string().length(64), preparedBy: Principal, amountPaise: z.string().regex(/^\d+$/),
    /** The approver's signature over this command (step-up-class plans). */
    signature: CommandSignature.optional() }),
  /** FIN-MDM-04: an approval no longer stands (the approver's authority or delegation changed); the plan needs re-approval. */
  PlanApprovalInvalidated: z.object({ planId: Id, bookId: Id, approver: Principal, reason: z.string() }),
  /** A proposal was withdrawn. `reason` required above the SoD limit and for plans policy cleared for an agent (L3/L4); absent on earlier discards. */
  PlanDiscarded: z.object({ planId: Id, bookId: Id, op: z.string(), reason: DecisionReason.optional() }),
  /** FIN-MDM-04: a saved plan can no longer be executed as prepared (its preparer's authority changed). */
  PlanMarkedStale: z.object({ planId: Id, bookId: Id, reason: z.string() }),
  /** FIN-OPS-02: financial incident register. Amounts are paise. */
  IncidentOpened: z.object({ incidentId: Id, title: z.string(), description: z.string(), books: z.array(Id), periods: z.array(z.string()),
    possibleLossPaise: z.string().regex(/^\d+$/), duplication: z.boolean(), owner: Principal }),
  IncidentUpdated: z.object({ incidentId: Id, containment: z.string().optional(), corrections: z.array(Id).optional(), owner: Principal.optional(),
    note: z.string().optional(), status: z.enum(["open", "contained"]) }),
  IncidentClosed: z.object({ incidentId: Id, reconciliationRef: z.string().min(1), owner: Principal, approvedBy: Principal, note: z.string().optional() }),
  /** FIN-GL-02/03: a recurring or recognition schedule was defined (it posts nothing until approved by a plan). */
  ScheduleCreated: z.object({ scheduleId: Id, bookId: Id, kind: z.enum(["recurring", "recognition"]), hash: z.string().length(64), policyVersion: z.string() }),
  /** An occurrence could not post as scheduled (locked period, amount above the approval, ledger refusal): a person decides. */
  ScheduleExceptionRaised: z.object({ scheduleId: Id, bookId: Id, occurrenceId: Id, period: z.string(), kind: z.enum(["post", "reverse"]),
    dueOn: IsoDate, reason: z.string() }),
} as const;

// ------------------------------------------------------------------ Consolidation events (FIN-GRP-01..04)
/**
 * Group of companies (design 6.4 group tenancy, 6.5 "Groups of companies"). Stream `<tenant>/group/<groupId>`
 * holds the group register: structure, chart mapping, effective-dated ownership and intercompany party
 * links. Every change except GroupDefined arrives through an approved ops plan on the group's
 * consolidation book (`planId`). Amounts are paise; percentages are basis points (10000 = 100%).
 */
const Bp = z.number().int().min(0).max(10000);
const PaiseStr = MinorString;
export const GroupEntity = z.object({
  entityId: Id, name: z.string().min(1).max(200),
  /** The entity's book in this tenant, or null for a linked tenant or an entity kept outside Q-Kuber. */
  bookId: Id.nullable(),
  /** Linked tenant publishing this entity's certified packs (design 6.4, structure 2), or null. */
  linkedTenant: Id.nullable(),
  /** Declared functional currency. A book's own configuration wins; non-INR entities are excluded, never translated. */
  functionalCurrency: z.string().regex(/^[A-Z]{3}$/),
});
export const Acquisition = z.object({
  date: IsoDate, costPaise: PaiseStr,
  /** The investor's account holding the investment (its entity chart). */
  investmentAccount: Id,
  /** The investee's equity at acquisition, per account of the investee's chart (paise, credit positive). */
  equity: z.array(z.object({ accountId: Id, amountPaise: PaiseStr })).min(1),
});
export const CONSOLIDATION = {
  GroupDefined: z.object({ groupId: Id, name: z.string().min(1).max(200), bookId: Id, parentEntityId: Id }),
  /** The group's entities (the whole list, replacing the previous one). */
  GroupEntitiesSet: z.object({ groupId: Id, entities: z.array(GroupEntity), planId: Id }),
  /** Group chart mapping: an entity account to a group account, overriding the default (the account's statement mapping). */
  GroupMappingSet: z.object({ groupId: Id, entityId: Id, accountId: Id, groupAccount: Id, groupAccountName: z.string().min(1).max(200), planId: Id }),
  /** Effective-dated ownership (FIN-GRP-03). A later record for the same parent and child from a later date supersedes it from then. */
  OwnershipRecorded: z.object({ groupId: Id, recordId: Id, parentEntityId: Id, childEntityId: Id, effectiveFrom: IsoDate,
    ownershipBp: Bp, votingBp: Bp, control: z.enum(["control", "joint_control", "significant_influence", "none"]),
    method: z.enum(["full", "equity", "excluded"]), exclusionReason: z.string().min(3).max(500).optional(),
    acquisition: Acquisition.optional(),
    /** Unrealised-profit margin on this pair's intra-group sales, basis points of the transfer price. */
    marginBp: Bp.optional(), planId: Id }),
  /** A party of `entityId`'s party master IS entity `counterpartyEntityId` (FIN-GRP-01). */
  IcPartyLinked: z.object({ groupId: Id, entityId: Id, partyId: Id, counterpartyEntityId: Id, planId: Id }),
  /** An intercompany difference put in dispute; stream `<tenant>/ic-dispute/<disputeId>`. */
  IcDisputeOpened: z.object({ disputeId: Id, groupId: Id, itemKey: z.string().min(1).max(500), senderEntityId: Id, receiverEntityId: Id,
    sentPaise: PaiseStr, receivedPaise: PaiseStr, classification: z.string(), reason: z.string().min(3).max(2000) }),
  /** One side's approver records its position; resolution needs both sides to agree (bilateral). */
  IcDisputePositionRecorded: z.object({ disputeId: Id, entityId: Id, agreedPaise: PaiseStr, note: z.string().min(3).max(2000) }),
  IcDisputeResolved: z.object({ disputeId: Id, agreedPaise: PaiseStr, positions: z.array(z.object({ entityId: Id, principal: Principal })) }),
  /** A consolidation run was committed (its journals are in the consolidation book); `supersedes`: runs it reversed. */
  ConsolidationRunRecorded: z.object({ groupId: Id, runId: Id, periodEnd: IsoDate, version: z.number().int().positive(), inputHash: z.string().length(64),
    journals: z.array(z.object({ journalId: Id, key: z.string(), contentHash: z.string().length(64) })), supersedes: z.array(Id), planId: Id }),
  /** A certified group close (FIN-GRP-04); a correction is a new version linked to the previous one. */
  GroupCloseCertified: z.object({ groupId: Id, snapshotId: Id, periodEnd: IsoDate, version: z.number().int().positive(), contentHash: z.string().length(64),
    previousSnapshotId: Id.nullable(), runId: Id, planId: Id }),
  /** Linked tenants (design 6.4): consent recorded in both tenants, stream `<tenant>/group-link/<linkId>`. */
  GroupLinkRequested: z.object({ linkId: Id, role: z.enum(["group", "subsidiary"]), groupTenant: Id, subsidiaryTenant: Id, groupId: Id, entityId: Id }),
  GroupLinkAccepted: z.object({ linkId: Id, role: z.enum(["group", "subsidiary"]) }),
  GroupLinkRevoked: z.object({ linkId: Id, role: z.enum(["group", "subsidiary"]), reason: z.string().min(3).max(500) }),
  /** A certified pack published over a link: recorded in the subsidiary's stream and, as received, in the group's. */
  LinkedPackPublished: z.object({ linkId: Id, packId: Id, entityId: Id, periodEnd: IsoDate, packHash: z.string().length(64),
    prevPackHash: z.string().length(64), role: z.enum(["group", "subsidiary"]) }),
  // ---------------------------------------------------------------- HO and branch accounting (design 6.5, FIN-GRP-01)
  /**
   * A branch book of the same legal entity as its head-office book (decentralised mode). Stream
   * `<tenant>/branches/<legalEntityId>`; each change through an approved ops plan on the HO book.
   */
  BranchLinked: z.object({ legalEntityId: Id, hoBookId: Id, branchBookId: Id, name: z.string().min(1).max(200), planId: Id }),
  /** The GSTIN a book is registered under (each GSTIN is a distinct person under GST law); through a plan on that book. */
  BranchGstinSet: z.object({ legalEntityId: Id, bookId: Id, gstin: z.string().regex(/^[0-9]{2}[A-Z0-9]{13}$/), planId: Id }),
  /**
   * A transfer sent from one book of the legal entity to another (stream `<tenant>/branch-transfer/<transferId>`).
   * `valuePaise`: what the receiver owes the sender (goods at invoice price plus tax). Goods carry their cost and the
   * loading (invoice price above cost); a taxable transfer between two GSTINs carries its tax invoice.
   */
  BranchTransferSent: z.object({ transferId: Id, legalEntityId: Id, fromBookId: Id, toBookId: Id, kind: z.enum(["cash", "charge", "goods"]), sentOn: IsoDate,
    valuePaise: PaiseStr, costPaise: PaiseStr.nullable(), loadingPaise: PaiseStr, senderJournalId: Id,
    tax: z.object({ invoiceNo: z.string().min(1).max(60), supplierGstin: z.string(), recipientGstin: z.string(), rateBp: Bp, taxablePaise: PaiseStr,
      igstPaise: PaiseStr, cgstPaise: PaiseStr, sgstPaise: PaiseStr }).nullable(), planId: Id }),
  /** The receiver confirmed what arrived; anything short stays in transit, open and visible (no plug). */
  BranchTransferReceived: z.object({ transferId: Id, receiptId: Id, receivedOn: IsoDate, amountPaise: PaiseStr, outstandingPaise: PaiseStr, receiverJournalId: Id, planId: Id }),
  /** The receiver wrote off what never arrived (loss, with its reason); the transfer is closed. */
  BranchTransferWrittenOff: z.object({ transferId: Id, amountPaise: PaiseStr, reason: z.string().min(3).max(500), journalId: Id, planId: Id }),
  /** A transfer between two branches, routed by HO in its own book (Branch account of the receiver against the sender's). */
  BranchTransferRouted: z.object({ transferId: Id, hoBookId: Id, amountPaise: PaiseStr, journalId: Id, planId: Id }),
} as const;

// ------------------------------------------------------------------ Period close (FIN-CLS-01..04, modules/close)
/**
 * Stream `<tenant>/close/<book>/<periodEnd>`: the checklist, account substantiation, the certified
 * close and its withdrawal on reopen, and restatements. Amounts are paise. Evidence is a reference
 * {kind, id, hash}; its content lives with the module that produced it.
 */
export const CloseEvidenceRef = z.object({ kind: z.enum(["bank_reconciliation", "schedule_reconciliation", "suspense_roll_forward", "fx_revaluation", "document"]), id: z.string().min(1).max(300),
  hash: z.string().regex(/^[0-9a-f]{64}$/) });
export const CLOSE = {
  CloseChecklistCreated: z.object({ bookId: Id, periodEnd: IsoDate, periodStart: IsoDate, templateVersion: z.string(),
    tasks: z.array(z.object({ taskId: Id, area: z.string(), owner: Principal.nullable(), deadline: IsoDate, dependsOn: z.array(Id), applicable: z.boolean(), reason: z.string().nullable() })) }),
  CloseTaskAssigned: z.object({ bookId: Id, periodEnd: IsoDate, taskId: Id, owner: Principal, deadline: IsoDate }),
  /** Completed by the owner (the plan's preparer) with its evidence, reviewed by a different person (the committer). */
  CloseTaskCompleted: z.object({ bookId: Id, periodEnd: IsoDate, taskId: Id, completedBy: Principal, reviewedBy: Principal, evidence: z.array(CloseEvidenceRef), planId: Id }),
  AccountSubstantiated: z.object({ bookId: Id, periodEnd: IsoDate, accountId: Id, glBalance: MinorString, source: z.string(), sourceBalance: MinorString.nullable(),
    items: z.number().int().nonnegative(), preparedBy: Principal, approvedBy: Principal, hash: z.string().length(64), planId: Id }),
  PeriodCloseCertified: z.object({ bookId: Id, periodEnd: IsoDate, closeId: Id, version: z.number().int().positive(), basisSeq: z.number().int().nonnegative(),
    contentHash: z.string().length(64), populationHash: z.string().length(64), reportSnapshots: z.array(z.object({ kind: z.string(), snapshotId: Id, contentHash: z.string().length(64) })),
    planId: Id }),
  /** FIN-CLS-04: a certification withdrawn visibly (close snapshot, substantiation, bank reconciliation dated in the period). */
  CloseCertificationWithdrawn: z.object({ bookId: Id, periodEnd: IsoDate, kind: z.enum(["close", "substantiation", "bank_reconciliation", "task", "report_snapshot"]), ref: z.string(), reason: z.string(), planId: Id }),
  RestatementRecorded: z.object({ bookId: Id, restatementId: Id, comparativePeriodEnd: IsoDate, supersedesCloseId: Id, journalId: Id, framework: z.string(),
    bridgeHash: z.string().length(64), changed: z.number().int().nonnegative(), planId: Id }),
  CloseDocumentRegistered: z.object({ bookId: Id, documentId: Id, sha256: z.string().length(64), periodEnd: IsoDate.nullable() }),
} as const;

// ------------------------------------------------------------------ Migration events (FIN-MIG-01..03)
/**
 * Legacy migration (design 16.7): a migration project per book, stream `<tenant>/migration/<projectId>`.
 * Source files, mapping approvals, loads (rehearsal or target), delta imports, rollbacks, decisions
 * (authority switch, fallback operators), parallel-run comparisons and the signed go-live. Amounts
 * are paise; source names and bank details never appear in these payloads (they are sealed in the
 * module's tables and the party master), and every payload is sealed like any event.
 */
const MigSource = z.enum(["tally", "zoho", "csv"]);
export const MIGRATION = {
  MigrationProjectCreated: z.object({ projectId: Id, bookId: Id, sourceSystem: MigSource, cutoff: IsoDate, scope: z.array(z.string()) }),
  /** A source file was parsed and retained (sealed); `purpose` source (masters, balances, open items, history), delta or comparison. */
  MigrationFileImported: z.object({ projectId: Id, fileId: Id, fileHash: Hex64, purpose: z.enum(["source", "delta", "comparison"]),
    kinds: z.array(z.string()), counts: z.record(z.string(), z.number().int()) }),
  /** A person approved the target of one source ledger (`sourceIdx`: keyed index of the source id, never its name). */
  MigrationMappingApproved: z.object({ projectId: Id, sourceIdx: z.string(), accountId: Id, partyId: Id.optional(), newAccount: z.boolean(), suggested: z.boolean() }),
  /** Opening GL journal and subledger open items loaded into a rehearsal or the target book. */
  MigrationLoadRecorded: z.object({ projectId: Id, loadId: Id, bookId: Id, kind: z.enum(["rehearsal", "target"]), journalIds: z.array(Id),
    openItems: z.number().int(), records: z.number().int(), reconciled: z.boolean(), contentHash: Hex64 }),
  /** Vouchers dated after the cut-off imported into a load's book; a reimport creates nothing. */
  MigrationDeltaImported: z.object({ projectId: Id, loadId: Id, bookId: Id, created: z.number().int(), duplicates: z.number().int(),
    changed: z.number().int(), held: z.number().int() }),
  /** Pre-cutover rollback: a rehearsal book discarded whole, or a target load voided with reversing entries. */
  MigrationLoadVoided: z.object({ projectId: Id, loadId: Id, bookId: Id, method: z.enum(["discard_book", "reversing_entries"]), reversals: z.array(Id), reason: z.string().min(3) }),
  /** Authority (system of record per process) or fallback operators, as a recorded decision. */
  MigrationDecisionRecorded: z.object({ projectId: Id, decisionId: Id, kind: z.enum(["authority", "fallback", "ca_designation", "ca_cosign"]), detail: z.record(z.string(), z.unknown()) }),
  MigrationComparisonRecorded: z.object({ projectId: Id, comparisonId: Id, from: IsoDate, to: IsoDate, contentHash: Hex64, differences: z.number().int() }),
  MigrationDifferenceExplained: z.object({ projectId: Id, comparisonId: Id, key: z.string(), category: z.string(), note: z.string().min(3) }),
  /** The cut-over: Q-Kuber becomes the book of record; a superuser's signature over the comparison and checklist. */
  MigrationWentLive: z.object({ projectId: Id, bookId: Id, comparisonId: Id, subjectHash: Hex64, goLive: IsoDate, signature: CommandSignature }),
  /** The Tally connector on a customer's PC was paired to the project with a one-time code (its public key is stored, never a secret). */
  MigrationConnectorPaired: z.object({ projectId: Id, connectorId: Id, name: z.string().min(1).max(80) }),
  MigrationConnectorRevoked: z.object({ projectId: Id, connectorId: Id }),
} as const;

// ------------------------------------------------------------------ Evidence events
export const EVIDENCE = {
  /**
   * One evidence record per committed action (section 14.7), assembled from the events it cites.
   * `recordHash` is SHA-256 over the canonical record; the event itself is sealed and chained.
   */
  EvidenceRecorded: z.object({
    evidenceId: Id, bookId: Id,
    subject: z.object({ kind: z.enum(["journal", "period_lock"]), id: z.string() }),
    recordHash: z.string().length(64),
    record: z.record(z.string(), z.unknown()),
  }),
} as const;

// ------------------------------------------------------------------ Identity events (audit trail)
/**
 * Membership, invitations, passkeys, sessions and separation settings, appended to the tenant's
 * identity stream (`<tenant>/identity`) in the same transaction as the change they record. The
 * actor is the event's meta.principal. Payloads are sealed like every event.
 */
const Books = z.array(z.string()).nullable();
export const IDENTITY = {
  BlogAuthorChanged: z.object({ author: Principal, enabled: z.boolean() }),
  BlogFeatureChanged: z.object({ id: z.string().uuid(), slot: z.number().int().min(1).max(3).nullable(), operatorWorkspace: z.string() }),
  BlogPostSubmitted: z.object({ id: z.string().uuid(), parentId: z.string().uuid().nullable() }),
  BlogPostModerated: z.object({ id: z.string().uuid(), decision: z.enum(["publish", "reject", "remove"]), operatorWorkspace: z.string() }),
  /** `partyId`: the party a Customer or Supplier membership is bound to (role model v2). */
  MemberAdded: z.object({ principal: Principal, role: z.string(), books: Books, source: z.string(), displayName: z.string(),
    reactivated: z.boolean().default(false), partyId: Id.optional() }),
  MemberRemoved: z.object({ principal: Principal }),
  /**
   * Role or book scope of an active member changed. A role change re-keys the principal (its prefix
   * is its role): `principal` is then the successor and `previousPrincipal` the one it replaced.
   */
  MemberRoleChanged: z.object({ principal: Principal, role: z.string(), books: Books, previousRole: z.string(), previousBooks: Books,
    previousPrincipal: Principal.optional(),
    /** Why, when a migration changed it (role model v2: "role model v2"). */
    reason: z.string().optional() }),
  /** `invitation` is the SHA-256 of the one-time code (the code itself is never recorded). */
  InvitationIssued: z.object({ invitation: z.string(), principal: Principal, role: z.string(), books: Books, expiresAt: z.string(), partyId: Id.optional() }),
  InvitationRedeemed: z.object({ invitation: z.string(), principal: Principal, credentialId: z.string() }),
  CredentialRegistered: z.object({ principal: Principal, credentialId: z.string() }),
  CredentialRevoked: z.object({ principal: Principal, credentialId: z.string() }),
  /** A native device (iOS) was paired: its own keypair now signs its requests (`@kuber/auth/device`), in place of a passkey. */
  DeviceRegistered: z.object({ principal: Principal, deviceId: z.string(), name: z.string() }),
  DeviceRevoked: z.object({ principal: Principal, deviceId: z.string() }),
  SettingsChanged: z.object({ soloOwner: z.boolean(), sodLimitPaise: z.string().nullable(), requireTwoAuthenticators: z.boolean().optional(),
    /** ORG-07: members may reset their own passkeys by email. */
    emailRecovery: z.boolean().optional(),
    /** ORG-10: self-approval when nobody else can approve. */
    selfApproveFallback: z.boolean().optional(),
    /** Second-person approval of plans (off unless an authority holder turns it on). */
    requireSecondApprover: z.boolean().optional(),
    previous: z.object({ soloOwner: z.boolean(), sodLimitPaise: z.string().nullable(), requireTwoAuthenticators: z.boolean().optional(),
      emailRecovery: z.boolean().optional(), selfApproveFallback: z.boolean().optional(), requireSecondApprover: z.boolean().optional() }).nullable() }),
  /** ORG-10: the one Head of Staff, at the top of the reporting lines. */
  HeadOfStaffChanged: z.object({ principal: Principal, previous: Principal.nullable() }),
  /** ORG-10: who a person reports to. */
  ReportingLineChanged: z.object({ principal: Principal, reportsTo: Principal.nullable(), previous: Principal.nullable() }),
  /** ORG-10: a preparer approved their own entry at or above the approval limit because nobody else could; for review. */
  SelfApprovalRecorded: z.object({ planId: z.string(), op: z.string(), bookId: z.string(), amountPaise: z.string(), preparer: z.string(), reason: z.string().max(500), why: z.string().max(500) }),
  /** The workspace's AI integration settings changed (settings.manage). Never carries the key itself, only whether it changed. */
  SkillModeChanged: z.object({ skillId: Id, digest: z.string().length(64), mode: z.enum(["approve", "deny", "auto"]), revision: z.number().int().positive() }),
  SkillUseRequested: z.object({ requestId: Id, bookId: Id, taskId: Id, skillId: Id, digest: z.string().length(64), decision: z.enum(["pending", "approved"]) }),
  SkillUseDecided: z.object({ requestId: Id, approved: z.boolean() }),
  SkillUseConsumed: z.object({ requestId: Id, bookId: Id, skillId: Id, taskId: Id }),
  AdminSettingsChanged: z.object({ llmDocumentsEnabled: z.boolean(), llmClassifyEnabled: z.boolean(), llmModel: z.string().nullable(),
    allowPostedTransactionEdits: z.boolean().default(false),
    agentTokensPerDay: z.number().int().nullable().optional(), agentStallRounds: z.number().int().nullable().optional(), developmentUsesProvider: z.boolean().optional(),
    apiKeyChanged: z.boolean(), hasApiKey: z.boolean(),
    processingApproval: z.object({ by: Principal, location: z.string() }).nullable().optional(),
    previous: z.object({ llmDocumentsEnabled: z.boolean(), llmClassifyEnabled: z.boolean(), llmModel: z.string().nullable(),
      allowPostedTransactionEdits: z.boolean().default(false) }).nullable() }),
  /** Organisation settings saved. The profile itself is sealed in identity.organisation; the event names what changed, never registration numbers. */
  OrganisationProfileChanged: z.object({ version: z.number().int().positive(), changed: z.array(z.string()), orgType: z.string(), territory: z.string(),
    framework: z.string(), modules: z.array(z.string()), previous: z.object({ orgType: z.string(), territory: z.string(), framework: z.string(), modules: z.array(z.string()) }).nullable() }),
  /** A person asked to be contacted about Premium; they consented, and this is how to reach them. */
  PremiumEnquiryRecorded: z.object({ feature: z.string().max(80), name: z.string().max(80), email: z.string().max(254), message: z.string().max(1000).optional(), consent: z.literal(true) }),
  /** The workspace's seat licence was set by the platform operator or from a signed licence key (null seats: no limit). */
  LicenceSet: z.object({ features: PremiumFeatures.optional(), seats: z.number().int().positive().nullable(), plan: z.string().nullable(), validUntil: z.string().nullable(),
    source: z.enum(["operator", "key"]).optional(), graceDays: z.number().int().min(0).optional(), licenceId: z.string().nullable().optional(),
    issuedAt: z.string().nullable().optional(), keyId: z.string().nullable().optional(),
    /** The platform console's operator, as tenant/principal, when the change came from another workspace. */
    operator: z.string().optional(), reason: z.string().optional(),
    previous: z.object({ features: PremiumFeatures.optional(), seats: z.number().int().positive().nullable(), plan: z.string().nullable(), validUntil: z.string().nullable(),
      licenceId: z.string().nullable().optional() }).nullable() }),
  /** A System Owner switched a registered agent tool off (or back on) for this workspace. The register itself is unchanged. */
  ToolSwitchChanged: z.object({ tool: z.string().regex(/^[a-z][a-z0-9_]{1,63}$/), disabled: z.boolean(), reason: z.string().nullable(), previous: z.boolean().nullable() }),
  /** F16: a policy version (by content hash) became known to this tenant's registry. Immutable thereafter. */
  PolicyVersionRegistered: z.object({ policyId: z.string(), version: z.number().int(), contentHash: z.string().length(64), event: z.string(),
    autonomy: AutonomyLevel, status: z.string(), effectiveFrom: z.string().nullable(), reviewBy: z.string().nullable() }),
  /** F16: a person approved one policy version as Finance or as Security. Two different people are needed; no agent can. */
  PolicyVersionApproved: z.object({ policyId: z.string(), contentHash: z.string().length(64), role: z.enum(["finance", "security"]), note: z.string().nullable() }),
  /** Write-only connector secret lifecycle. Authentication material is never copied into history. */
  ConnectorCredentialChanged: z.object({ credentialId: z.string(), version: z.number().int().positive(), revoked: z.boolean(),
    endpoint: z.string().nullable(), books: z.array(z.string()), allow: z.array(z.string()), modelLocation: z.string().nullable(), expiresAt: z.string().nullable() }),
  /**
   * Account recovery (design 16.4): an operator issued a one-time code for an EXISTING member who
   * lost access. `invitation` is the SHA-256 of the code; `reason` why; `revokeExisting` whether
   * redeeming it revokes the member's other passkeys.
   */
  RecoveryIssued: z.object({ invitation: z.string(), principal: Principal, reason: z.string(), revokeExisting: z.boolean(), expiresAt: z.string(),
    /** ORG-07: "email" when the member asked for it from the sign-in page and it went to their verified recovery address; absent: operator tooling. */
    channel: z.enum(["operator", "email"]).optional() }),
  /**
   * ORG-07: a member's recovery email changed. Never carries the address itself (it is sealed in
   * identity.member_emails): `requested` a confirmation link went to a new address, `verified` the
   * link was opened, `removed` the member took it off, `operator` set by operator tooling (verified).
   */
  /**
   * ORG-08/09: a workspace's own model provider (`llm`) or message service (`mail`) was set, changed
   * or removed. Never the key or password: only whether one is stored and whether it changed.
   */
  IntegrationChanged: z.object({ kind: z.enum(["llm", "mail", "mailbox", "otp"]), change: z.enum(["set", "removed"]), provider: z.string().nullable(),
    config: z.record(z.string(), z.unknown()).nullable(), secretChanged: z.boolean(), hasSecret: z.boolean(), version: z.number().int(),
    previous: z.object({ provider: z.string(), config: z.record(z.string(), z.unknown()) }).nullable() }),
  /** ORG-08/09: an administrator checked the connection; the outcome only (no key, no response body). */
  IntegrationTested: z.object({ kind: z.enum(["llm", "mail", "mailbox", "otp"]), provider: z.string(), ok: z.boolean(), detail: z.string().max(300) }),
  /** A key in the workspace's key store was added, replaced or removed: its name and last four characters only, never the value. */
  TenantKeyChanged: z.object({ name: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/), change: z.enum(["added", "replaced", "removed"]), hint: z.string().max(8).nullable(), version: z.number().int() }),
  /**
   * ORG-13: a workspace snapshot was taken (manual, or automatically before a restore), imported from a file,
   * downloaded or deleted. Ids, counts and digests only; never the data.
   */
  WorkspaceSnapshotTaken: z.object({ snapshotId: z.string().uuid(), kind: z.enum(["manual", "pre-restore"]), takenAt: z.string(), bytes: z.number().int().nonnegative(),
    rows: z.number().int().nonnegative(), manifestSha256: z.string().regex(/^[0-9a-f]{64}$/) }),
  WorkspaceSnapshotImported: z.object({ snapshotId: z.string().uuid(), takenAt: z.string(), bytes: z.number().int().nonnegative(), manifestSha256: z.string().regex(/^[0-9a-f]{64}$/) }),
  WorkspaceSnapshotDownloaded: z.object({ snapshotId: z.string().uuid(), bytes: z.number().int().nonnegative() }),
  WorkspaceSnapshotDeleted: z.object({ snapshotId: z.string().uuid() }),
  /** ORG-13: the workspace was restored to a snapshot: events recorded after it were rolled back (kept in the pre-restore snapshot). */
  WorkspaceRestored: z.object({ restoreId: z.string().uuid(), snapshotId: z.string().uuid(), preRestoreSnapshotId: z.string().uuid(), takenAt: z.string(),
    manifestSha256: z.string().regex(/^[0-9a-f]{64}$/), removedEvents: z.number().int().nonnegative(), reinsertedEvents: z.number().int().nonnegative(),
    tables: z.number().int().nonnegative(), rows: z.number().int().nonnegative() }),
  RecoveryEmailChanged: z.object({ principal: Principal, change: z.enum(["requested", "verified", "removed", "operator"]) }),
  /** The recovery code was redeemed: a new passkey for the same principal, and the passkeys it revoked. */
  RecoveryCompleted: z.object({ invitation: z.string(), principal: Principal, credentialId: z.string(), revokedCredentials: z.array(z.string()) }),
  /** `session` is the SHA-256 of the session id. */
  SessionRevoked: z.object({ session: z.string(), principal: Principal.nullable() }),
  /** FIN-MDM-04: the tenant's authority matrix (amount bands per action, book and role) was switched on or off. */
  AuthorityMatrixChanged: z.object({ enabled: z.boolean(), previous: z.boolean().nullable() }),
  /** FIN-MDM-04: one band: `maxPaise` null means no limit; `removed` falls back to the default (POL-002). */
  AuthorityBandSet: z.object({ action: z.string(), bookId: z.string().nullable(), role: z.string(), maxPaise: z.string().nullable(),
    previousMaxPaise: z.string().nullable(), removed: z.boolean() }),
  DelegationGranted: z.object({ delegationId: Id, grantor: Principal, grantee: Principal, action: z.string(), books: Books,
    maxPaise: z.string().regex(/^\d+$/), validFrom: z.string(), validTo: z.string() }),
  DelegationRevoked: z.object({ delegationId: Id, grantor: Principal, grantee: Principal, reason: z.string() }),
  /** FIN-MDM-04 conflict rule: this member may not approve plans that pay this party. */
  RelatedPartyFlagged: z.object({ principal: Principal, partyId: Id, note: z.string() }),
  RelatedPartyCleared: z.object({ principal: Principal, partyId: Id, note: z.string() }),
  /** FIN-MDM-05: a reviewer's disposition of one access-review item. */
  AccessReviewDisposed: z.object({ itemId: z.string(), kind: z.string(), subject: Principal.nullable(),
    decision: z.enum(["appropriate", "revoke", "investigate", "accepted"]), note: z.string() }),
  /** FIN-OPS-03 kill switch: autonomous posting for the tenant (bookId null) or one book goes to human review. */
  /** AGT-09: `scope` "copilot" halts only the model-driven copilot; absent means "autonomy" (FIN-OPS-03). */
  AutonomyHalted: z.object({ bookId: z.string().nullable(), reason: z.string(), scope: z.enum(["autonomy", "copilot"]).optional() }),
  AutonomyResumed: z.object({ bookId: z.string().nullable(), reason: z.string(), scope: z.enum(["autonomy", "copilot"]).optional() }),
  /** Role model v2: a guest may read this item (a certified snapshot, or a report of a book) until `expiresAt`. */
  ShareGranted: z.object({ shareId: Id, grantee: Principal, itemType: z.enum(["snapshot", "report"]), itemId: z.string(), expiresAt: z.string() }),
  ShareRevoked: z.object({ shareId: Id, grantee: Principal }),
  /** Role model v2: a customer raised a query (a case) about its own records; stream `<tenant>/portal/<partyId>`. */
  PortalQueryOpened: z.object({ queryId: Id, partyId: Id, subject: z.string(), message: z.string(), reference: z.string().optional() }),
  /** Role model v2: a certified snapshot was published to investors, or withdrawn. */
  SnapshotPublished: z.object({ snapshotId: Id, bookId: Id, published: z.boolean() }),
  /** Design 7.3 data use: the owner allowed (or withdrew) the tenant's history for offline policy optimisation (Dream-RSI). */
  OptimisationOptInChanged: z.object({ optIn: z.boolean(), previous: z.boolean().nullable() }),
} as const;

// ------------------------------------------------------------------ Dream-RSI events (design 7.2)
/**
 * Offline policy optimisation. Promotion is not deployment: a winning autonomy policy is recorded
 * as a proposal, and only an approval by a person with autonomy.manage applies it (the agent then
 * appends AutonomyTuningApplied). Payloads carry hashes and thresholds, never personal data.
 */
export const DREAM = {
  DreamProposalRecorded: z.object({ proposalId: Id, family: z.enum(["autonomy"]), bookId: Id, segments: z.array(z.string()).min(1),
    seed: z.number().int(), poolHash: z.string().length(64), reportHash: z.string().length(64), evidence: z.string() }),
  DreamProposalApproved: z.object({ proposalId: Id, family: z.enum(["autonomy"]), bookId: Id, segments: z.array(z.string()).min(1),
    reportHash: z.string().length(64) }),
  DreamProposalRejected: z.object({ proposalId: Id, reason: z.string().min(1) }),
} as const;

// ------------------------------------------------------------------ Bank events (FIN-CASH-01..03, modules/bank)
/**
 * Bank-account register, statement integrity, exceptions and certified bank reconciliations.
 * Stream `<tenant>/bank/<bookId>/<bankAccountId>`; exceptions `<tenant>/bank-exceptions/<bookId>`.
 * Payloads are sealed like every event; the account number is sealed here and in bank.accounts.
 */
const BankStatus = z.enum(["verified", "held"]);
export const BANK = {
  BankAccountRegistered: z.object({ bankAccountId: Id, bookId: Id, glAccountId: Id, bankName: z.string().min(1).max(200),
    accountNumber: z.string().regex(/^[0-9]{6,20}$/), ifsc: z.string().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/), masked: z.string(),
    accountIdx: z.string(), currency: z.string().regex(/^[A-Z]{3}$/), staleDays: z.number().int().positive(), feeTolerancePaise: MinorString }),
  /** A statement file: `verified` (identity, arithmetic and rows proven; its lines were submitted) or `held` (nothing submitted). */
  BankStatementImported: z.object({ statementId: Id, bookId: Id, bankAccountId: Id, status: BankStatus,
    provenance: z.enum(["uploaded", "authenticated"]), periodFrom: IsoDate, periodTo: IsoDate,
    opening: MinorString.nullable(), closing: MinorString.nullable(), contentHash: z.string().length(64),
    rows: z.number().int(), accepted: z.number().int(), duplicates: z.number().int(), skipped: z.number().int(),
    signalId: Id.nullable(), identity: z.enum(["proven", "mismatch", "missing"]), problems: z.array(z.string()),
    /** Where the account identity came from: the statement's own header lines, or the number the uploader typed. */
    identitySource: z.enum(["file", "declared"]).nullable().optional() }),
  /** The common exception record (CFO §2): a case with owner, due time and its hold. */
  BankExceptionRaised: z.object({ caseId: Id, bookId: Id, bankAccountId: Id.nullable(), requirement: z.string(), sourceId: z.string(),
    cause: z.string(), amount: MinorString.nullable(), period: z.string().nullable(), owner: z.string(), dueBy: IsoDate,
    hold: z.enum(["import", "certification", "none"]) }),
  BankExceptionResolved: z.object({ caseId: Id, bookId: Id, resolution: z.string().min(3) }),
  /** FIN-CASH-03: the certified reconciliation (sealed body in reporting.snapshots, snapshotId). */
  BankReconciliationCertified: z.object({ reconciliationId: Id, bookId: Id, bankAccountId: Id, periodFrom: IsoDate, periodEnd: IsoDate,
    version: z.number().int().positive(), snapshotId: Id, contentHash: z.string().length(64), statementHashes: z.array(z.string()),
    ledgerSeq: z.number().int(), ledgerHash: z.string().nullable(), preparedBy: Principal, certifiedBy: Principal, planId: Id }),
  /** A later posting (or statement movement) into the certified period: the certification no longer stands. */
  BankReconciliationWithdrawn: z.object({ reconciliationId: Id, bookId: Id, bankAccountId: Id, periodEnd: IsoDate, reason: z.string(),
    journalId: Id.optional(), statementId: Id.optional() }),
  /**
   * FIN-CASH-03: a timing item outstanding at the account's opening date, declared individually: an entry on the
   * account dated before the opening date (journalId), or a standalone item inside the books' opening balance.
   * amount: signed paise (+ = deposit in transit, - = outstanding payment).
   */
  BankOpeningItemDeclared: z.object({ itemId: Id, bookId: Id, bankAccountId: Id, journalId: Id.nullable(), txnDate: IsoDate,
    amount: MinorString, narration: z.string().min(1).max(500), reference: z.string().max(100).nullable() }),
  BankOpeningItemRemoved: z.object({ itemId: Id, bookId: Id, bankAccountId: Id, reason: z.string().min(3) }),
} as const;

/**
 * Payables and receivables (FIN-AP-01..04, AP-06, FIN-REV-04..06, modules/subledger). The open items themselves are the
 * GL's control-account lines; these events are what the subledger adds: disputes, collection notes, duplicate reviews,
 * supplier statement reconciliations and payment batches. Stream `<tenant>/subledger/<book>`.
 */
const Side = z.enum(["payable", "receivable"]);
const BatchItem = z.object({ itemId: Id, journalId: Id, accountId: Id, partyId: Id, amount: MinorString, docNo: z.string().nullable(),
  /** sha256 of the released beneficiary bank details the batch was approved for (FIN-AP-04: a changed beneficiary voids the approval). */
  beneficiary: z.string().length(64) });
export const SUBLEDGER = {
  OpenItemDisputed: z.object({ caseId: Id, bookId: Id, side: Side, itemId: Id, partyId: Id, amount: MinorString, reason: z.string().min(3).max(1000) }),
  OpenItemDisputeResolved: z.object({ caseId: Id, bookId: Id, resolution: z.string().min(3).max(1000) }),
  /** FIN-REV-05: a promise to pay, a collection action, or reminders frozen or unfrozen for an item or a whole party (itemId null). */
  OpenItemNoted: z.object({ noteId: Id, bookId: Id, side: Side, partyId: Id, itemId: Id.nullable(),
    kind: z.enum(["promise", "action", "reminder", "freeze_reminders", "unfreeze_reminders"]), note: z.string().min(1).max(1000),
    on: IsoDate, amount: MinorString.nullable(), promisedFor: IsoDate.nullable() }),
  /** FIN-AP-01: two similar items reviewed and found to be different documents (not a duplicate). */
  DuplicateReviewed: z.object({ bookId: Id, side: Side, itemIds: z.array(Id).length(2), decision: z.enum(["distinct"]), reason: z.string().min(3).max(1000) }),
  /** FIN-AP-03: a supplier (or customer) statement reconciled by document, with the cases its differences raised. */
  PartyStatementReconciled: z.object({ reconciliationId: Id, bookId: Id, side: Side, partyId: Id, asOf: IsoDate, contentHash: z.string().length(64),
    statementBalance: MinorString, bookBalance: MinorString, matched: z.number().int(), differences: z.number().int(), caseIds: z.array(Id) }),
  StatementDifferenceRaised: z.object({ caseId: Id, bookId: Id, side: Side, partyId: Id, reconciliationId: Id,
    kind: z.enum(["missing_in_books", "missing_in_statement", "amount_differs"]), docNo: z.string().nullable(), itemId: Id.nullable(),
    statementAmount: MinorString.nullable(), bookAmount: MinorString.nullable() }),
  StatementDifferenceResolved: z.object({ caseId: Id, bookId: Id, resolution: z.string().min(3).max(1000) }),
  /** FIN-AP-04: an approved payment proposal; its items' residuals are reserved until it is released or voided. */
  PaymentBatchApproved: z.object({ batchId: Id, bookId: Id, planId: Id, bankGlAccountId: Id, payOn: IsoDate, items: z.array(BatchItem).min(1),
    total: MinorString, preparedBy: Principal, approvedBy: Principal }),
  /** FIN-AP-06: the payment file, by its hash; exportNo > 1 is a re-export of the same approved batch, never a new one. */
  PaymentBatchExported: z.object({ batchId: Id, bookId: Id, exportNo: z.number().int().positive(), fileHash: z.string().length(64), format: z.string() }),
  PaymentBatchReleased: z.object({ batchId: Id, bookId: Id, planId: Id, bankReference: z.string().min(1).max(100), journalIds: z.array(Id), releasedBy: Principal }),
  PaymentBatchVoided: z.object({ batchId: Id, bookId: Id, reason: z.string().min(3).max(1000) }),
  /**
   * FIN-AP-05: the payment lifecycle after approval. Submitted: the exported file (by hash) was handed to the bank under a
   * submission reference. Unknown: no answer (a timeout, a portal error); nothing may be resubmitted until an inquiry with
   * the bank by that reference says what happened. Acknowledged: the bank accepted the batch (its reference); the payment
   * is in transit and the bill stays open. Settled: statement lines of the bank account cleared the payment; only then is
   * the bill settled, once. Rejected: the bank refused it; the reservation is released. Returned: after settlement, the
   * bank sent one item back; the bill is reinstated with the statement line as evidence.
   */
  PaymentBatchSubmitted: z.object({ batchId: Id, bookId: Id, exportNo: z.number().int().positive(), fileHash: z.string().length(64),
    channel: z.enum(["bank_portal", "host_to_host", "api"]), submissionRef: z.string().min(3).max(100) }),
  PaymentOutcomeUnknown: z.object({ batchId: Id, bookId: Id, submissionRef: z.string().min(3).max(100), note: z.string().min(3).max(1000) }),
  PaymentBatchInquired: z.object({ batchId: Id, bookId: Id, submissionRef: z.string().min(3).max(100), inquiryRef: z.string().min(3).max(200),
    finding: z.enum(["received", "not_received", "rejected"]), bankReference: z.string().min(1).max(100).nullable(), note: z.string().min(3).max(1000) }),
  PaymentBatchAcknowledged: z.object({ batchId: Id, bookId: Id, planId: Id, bankReference: z.string().min(1).max(100), journalId: Id, acknowledgedBy: Principal }),
  PaymentBatchRejected: z.object({ batchId: Id, bookId: Id, reason: z.string().min(3).max(1000), bankReference: z.string().max(100).nullable(),
    planId: Id.nullable(), reversalJournalId: Id.nullable() }),
  PaymentBatchSettled: z.object({ batchId: Id, bookId: Id, planId: Id, journalId: Id, statementTxnIds: z.array(z.string().min(1)).min(1) }),
  PaymentItemReturned: z.object({ batchId: Id, bookId: Id, planId: Id, itemId: Id, amount: MinorString, journalId: Id, statementTxnId: z.string().min(1),
    reason: z.string().min(3).max(1000) }),
} as const;

/**
 * Indirect and withholding tax (FIN-TAX-01..04, modules/tax). Rules are versioned with effective dates, a cited source
 * and a reviewer other than the preparer (stream `<tenant>/tax-rules`); a book's tax records (stream `<tenant>/tax/<book>`)
 * are review cases, imported GSTR-2B data, input-credit eligibility decisions, TDS challans and the returns' lifecycle.
 * The postings themselves (TDS deducted and deposited, credit reversed and re-availed) are GL journals.
 */
const TaxKind = z.enum(["gst", "tds"]);
const Gstr2bLine = z.object({ supplierGstin: z.string().min(15).max(15), docNo: z.string().min(1).max(40), date: IsoDate, taxable: MinorString, tax: MinorString,
  itcAvailable: z.boolean() });
export const TAX = {
  TaxRuleProposed: z.object({ ruleId: Id, version: z.number().int().positive(), kind: TaxKind, code: z.string().min(1).max(40), title: z.string().min(3).max(200),
    /** Basis points: 1% = 100. */
    rateBp: z.number().int().min(0).max(10_000), rateNoPanBp: z.number().int().min(0).max(10_000).nullable(),
    thresholdSingle: MinorString.nullable(), thresholdYear: MinorString.nullable(),
    trigger: z.enum(["earlier_of_credit_or_payment", "payment", "credit", "supply"]), depositDay: z.number().int().min(1).max(31).nullable(),
    effectiveFrom: IsoDate, effectiveTo: IsoDate.nullable(), source: z.string().min(5).max(500), notes: z.string().max(1000).nullable() }),
  TaxRuleApproved: z.object({ ruleId: Id, version: z.number().int().positive() }),
  TaxCaseRaised: z.object({ caseId: Id, bookId: Id, kind: z.enum(["no_rule", "missing_pan", "itc_mismatch", "late_deposit", "return_rejected", "other"]),
    ref: z.string().max(200), detail: z.string().min(3).max(1000) }),
  TaxCaseResolved: z.object({ caseId: Id, bookId: Id, resolution: z.string().min(3).max(1000) }),
  Gstr2bImported: z.object({ importId: Id, bookId: Id, period: z.string().regex(/^\d{4}-\d{2}$/), contentHash: z.string().length(64), lines: z.array(Gstr2bLine).max(50_000) }),
  /** FIN-TAX-02: eligibility is a person's decision (e.g. blocked credit, CGST Act s.17(5)), separate from availability in GSTR-2B. */
  ItcEligibilityDecided: z.object({ bookId: Id, journalId: Id, eligible: z.boolean(), reason: z.string().min(3).max(500) }),
  TdsChallanRecorded: z.object({ challanId: Id, bookId: Id, period: z.string().regex(/^\d{4}-\d{2}$/), bsr: z.string().regex(/^\d{7}$/), challanNo: z.string().regex(/^\d{1,5}$/),
    depositedOn: IsoDate, amount: MinorString, journalId: Id, planId: Id }),
  /** FIN-TAX-04: a return prepared from the books; version > 1 supersedes the earlier version (an amendment or a correction). */
  TaxReturnPrepared: z.object({ returnId: Id, bookId: Id, form: z.enum(["GSTR-1", "GSTR-3B", "26Q"]), period: z.string().min(7).max(10), version: z.number().int().positive(),
    supersedes: z.number().int().positive().nullable(), contentHash: z.string().length(64), totals: z.record(z.string(), MinorString) }),
  TaxReturnReviewed: z.object({ returnId: Id, version: z.number().int().positive(), decision: z.enum(["approved", "returned"]), note: z.string().max(1000).nullable() }),
  TaxReturnSubmitted: z.object({ returnId: Id, version: z.number().int().positive(), channel: z.string().min(2).max(100) }),
  TaxReturnAcknowledged: z.object({ returnId: Id, version: z.number().int().positive(), ackNo: z.string().min(3).max(100), ackDate: IsoDate, documentHash: z.string().length(64).nullable() }),
  TaxReturnRejected: z.object({ returnId: Id, version: z.number().int().positive(), reason: z.string().min(3).max(1000) }),
} as const;

/**
 * Fixed assets (FIN-FA-01/02, modules/assets). The register (stream `<tenant>/assets/<book>`) holds each asset's
 * identity, component, custodian, location, capex authorisation and depreciation policy, its available-for-use date
 * and evidence, prospective changes in estimate, transfers and disposals. Amounts (cost, depreciation, impairment,
 * proceeds) are GL journals carrying the asset's id as a line dimension, so the register always ties to the ledger.
 */
const DepMethod = z.enum(["slm", "wdv"]);
const Month = z.string().regex(/^\d{4}-\d{2}$/);
export const ASSETS = {
  AssetRegistered: z.object({ assetId: Id, bookId: Id, name: z.string().min(2).max(200), assetClass: z.string().min(2).max(80), parentId: Id.nullable(),
    custodian: z.string().max(200).nullable(), location: z.string().max(200).nullable(), capexRef: z.string().max(100).nullable(), costAccount: Id,
    method: DepMethod, usefulLifeMonths: z.number().int().positive().max(1200), residualValue: MinorString, wdvRateBp: z.number().int().min(1).max(10_000).nullable() }),
  /** FIN-FA-01: available for use (depreciation may start), on approved evidence; CWIP moved to cost in `journalId`. */
  AssetAvailable: z.object({ assetId: Id, bookId: Id, availableOn: IsoDate, evidence: z.string().min(3).max(1000), journalId: Id.nullable(), planId: Id }),
  /** FIN-FA-02: a change in useful life, residual value or method, prospective from `effectiveFrom` (Ind AS 8 / IAS 8). */
  AssetEstimateChanged: z.object({ assetId: Id, bookId: Id, effectiveFrom: Month, method: DepMethod, remainingLifeMonths: z.number().int().positive().max(1200),
    residualValue: MinorString, wdvRateBp: z.number().int().min(1).max(10_000).nullable(), reason: z.string().min(3).max(1000), planId: Id }),
  AssetTransferred: z.object({ assetId: Id, bookId: Id, on: IsoDate, custodian: z.string().max(200).nullable(), location: z.string().max(200).nullable(), reason: z.string().min(3).max(500) }),
  /** FIN-FA-02: a full or partial disposal or retirement; `portionBp` of the asset left at the time (10000 = all of it). */
  AssetDisposed: z.object({ assetId: Id, bookId: Id, on: IsoDate, portionBp: z.number().int().min(1).max(10_000), proceeds: MinorString, journalId: Id, planId: Id }),
  /**
   * FIN-FA-03: a block of assets under the Income-tax Act, 1961 (s.2(11), s.32, s.43(6)): its rate (and the additional
   * depreciation rate of s.32(1)(iia) for eligible new plant) from a tax year on, with the cited source. The first
   * definition carries the written down value brought in at the start of `fromYear` (tax year = April to March,
   * named by the calendar year it starts in). A later definition of the same block changes the rates from its year.
   */
  TaxBlockDefined: z.object({ blockId: Id, bookId: Id, name: z.string().min(2).max(120), fromYear: z.number().int().min(1990).max(2200), rateBp: z.number().int().min(0).max(10_000),
    additionalRateBp: z.number().int().min(0).max(10_000).nullable(), openingWdv: MinorString, source: z.string().min(3).max(500), planId: Id }),
  /** FIN-FA-03: an asset belongs to a block; its actual cost for tax (s.43(1)) is its book cost unless stated; eligibility for additional depreciation. */
  AssetTaxBlockAssigned: z.object({ assetId: Id, bookId: Id, blockId: Id, taxCost: MinorString.nullable(), additionalEligible: z.boolean(), reason: z.string().min(3).max(500) }),
  /** FIN-FA-03: a tax year's block schedule, frozen; the next year opens on its closing written down values. */
  TaxYearClosed: z.object({ bookId: Id, year: z.number().int().min(1990).max(2200), planId: Id,
    blocks: z.array(z.object({ blockId: Id, rateBp: z.number().int(), additionalRateBp: z.number().int().nullable(), opening: MinorString, additionsFull: MinorString,
      additionsHalf: MinorString, deductions: MinorString, depreciation: MinorString, additional: MinorString, additionalCarried: MinorString, closing: MinorString,
      shortTermGain: MinorString, shortTermLoss: MinorString, ceased: z.boolean() })) }),
} as const;

/**
 * Cash position and forecast (FIN-CASH-04/05, modules/cash). Per book (stream `<tenant>/cash/<book>`): restricted cash
 * (liens, margin money, escrow) by GL cash account, credit facilities, forecast assumptions (an override of an open
 * item's timing or probability, or a manual receipt or disbursement, replaced by its actual journal) and the policy.
 * Balances, uncleared items and open items come from the GL, bank statements and the subledger, never from here.
 */
const Confidence = z.enum(["high", "medium", "low"]);
export const CASH = {
  CashRestrictionSet: z.object({ restrictionId: Id, bookId: Id, glAccountId: Id, amount: MinorString, reason: z.string().min(3).max(500), from: IsoDate, until: IsoDate.nullable() }),
  CashRestrictionReleased: z.object({ restrictionId: Id, bookId: Id, on: IsoDate, reason: z.string().min(3).max(500) }),
  CreditFacilitySet: z.object({ facilityId: Id, bookId: Id, lender: z.string().min(2).max(200), limit: MinorString, loanAccountId: Id, committed: z.boolean(), expiresOn: IsoDate.nullable() }),
  ForecastItemSet: z.object({ itemId: Id, bookId: Id, kind: z.enum(["override", "manual"]), ref: z.string().max(200).nullable(), direction: z.enum(["in", "out"]).nullable(),
    amount: MinorString.nullable(), date: IsoDate, probabilityBp: z.number().int().min(0).max(10_000), owner: z.string().min(2).max(200), confidence: Confidence,
    description: z.string().min(3).max(500), recurrence: z.enum(["none", "weekly", "monthly"]), until: IsoDate.nullable() }),
  /** The forecast item happened: its actual is `journalId` (it leaves the forecast, so it is never counted twice). */
  ForecastItemRealised: z.object({ itemId: Id, bookId: Id, journalId: Id, on: IsoDate }),
  ForecastItemRemoved: z.object({ itemId: Id, bookId: Id, reason: z.string().min(3).max(500) }),
  /**
   * A recurring cash flow proposed from repeated confirmed payment messages was accepted by a person: its forecast item
   * (`itemId`, written in the same append) is the assumption. `journalIds` are the confirmed entries it rests on.
   */
  RecurringProposalAccepted: z.object({ proposalId: Id, bookId: Id, itemId: Id, recurrence: z.enum(["weekly", "monthly"]), journalIds: z.array(Id).min(1).max(400) }),
  /** A person said the proposed pattern is not a standing arrangement; the same pattern is not proposed again. */
  RecurringProposalDismissed: z.object({ proposalId: Id, bookId: Id, reason: z.string().min(3).max(500) }),
  CashPolicySet: z.object({ bookId: Id, minimumCash: MinorString, horizonWeeks: z.number().int().min(4).max(52) }),
} as const;

/** Budgets, forecasts, scenarios, spending control and cost allocation (FIN-PLAN-01..03, FIN-COST-01, FIN-RPT-03). */
const PlanLine = z.object({ accountId: Id, segment: Id.nullable(), month: z.string().regex(/^\d{4}-\d{2}$/), amount: MinorString, driver: z.string().max(500).nullable(), owner: z.string().min(2).max(200) });
export const PLANNING = {
  PlanVersionCreated: z.object({ versionId: Id, bookId: Id, kind: z.enum(["budget", "forecast", "scenario"]), name: z.string().min(2).max(200), fiscalYearFrom: IsoDate, fiscalYearTo: IsoDate,
    basis: z.enum(["accrual", "invoiced"]), cash: z.boolean(), control: z.enum(["hard", "soft", "none"]), dimension: Id.nullable(), revises: Id.nullable(), asOf: IsoDate.nullable(),
    assumptions: z.string().max(2000).nullable() }),
  PlanLinesSet: z.object({ versionId: Id, bookId: Id, lines: z.array(PlanLine).max(20_000) }),
  PlanSubmitted: z.object({ versionId: Id, bookId: Id }),
  PlanDecided: z.object({ versionId: Id, bookId: Id, approved: z.boolean(), note: z.string().max(1000) }),
  /** The preparer or submitter takes a submitted version back to draft before anyone decides it (26 Nov 2026). */
  PlanWithdrawn: z.object({ versionId: Id, bookId: Id, reason: z.string().min(3).max(1000) }),
  BudgetTransferRequested: z.object({ transferId: Id, bookId: Id, versionId: Id, fromAccountId: Id, fromSegment: Id.nullable(), toAccountId: Id, toSegment: Id.nullable(), amount: MinorString,
    reason: z.string().min(3).max(1000) }),
  BudgetTransferDecided: z.object({ transferId: Id, bookId: Id, approved: z.boolean(), note: z.string().max(1000) }),
  SpendRequested: z.object({ requestId: Id, bookId: Id, versionId: Id, accountId: Id, segment: Id.nullable(), amount: MinorString, date: IsoDate, description: z.string().min(3).max(1000),
    partyId: Id.nullable(), availableBefore: MinorString, overBudget: z.boolean(), authority: z.enum(["within", "override", "emergency"]), overrideReason: z.string().max(1000).nullable(),
    ratifyBy: IsoDate.nullable() }),
  SpendDecided: z.object({ requestId: Id, bookId: Id, approved: z.boolean(), note: z.string().max(1000) }),
  SpendRatified: z.object({ requestId: Id, bookId: Id, note: z.string().max(1000) }),
  CommitmentClosed: z.object({ requestId: Id, bookId: Id, reason: z.string().min(3).max(1000) }),
  AllocationRuleSet: z.object({ ruleId: Id, bookId: Id, name: z.string().min(2).max(200), sequence: z.number().int().min(0).max(1000), dimension: Id, source: Id, accounts: z.array(Id).max(500),
    drivers: z.array(z.object({ segment: Id, quantity: z.string().regex(/^\d+(\.\d{1,6})?$/) })).min(1).max(500), basis: z.string().min(2).max(500), active: z.boolean() }),
  AllocationRunPrepared: z.object({ runId: Id, bookId: Id, dimension: Id, from: IsoDate, to: IsoDate, ledgerSeq: z.number().int(), status: z.enum(["ready", "held"]), held: z.array(z.string()),
    results: z.array(z.any()), rules: z.array(z.any()) }),
  AllocationRunDecided: z.object({ runId: Id, bookId: Id, approved: z.boolean(), note: z.string().max(1000) }),
  CovenantSet: z.object({ covenantId: Id, bookId: Id, name: z.string().min(2).max(200), lender: z.string().min(2).max(200), metricId: Id, comparator: z.enum(["gte", "lte"]),
    threshold: z.string().regex(/^-?\d+(\.\d{1,6})?$/), active: z.boolean() }),
  ManagementActionSet: z.object({ actionId: Id, bookId: Id, title: z.string().min(3).max(500), owner: z.string().min(2).max(200), due: IsoDate, status: z.enum(["open", "done", "dropped"]),
    ref: z.string().max(500).nullable(), note: z.string().max(2000).nullable() }),
  // FIN-PLAN-04: a driver-based forecast with its frozen input snapshot, drivers and overlays kept apart; accuracy exclusions.
  ForecastBuilt: z.object({ versionId: Id, bookId: Id, asOf: IsoDate, ledgerSeq: z.number().int().min(0), snapshotFrom: IsoDate, snapshotHash: z.string().length(64),
    snapshot: z.array(z.object({ accountId: Id, segment: Id.nullable(), month: z.string().regex(/^\d{4}-\d{2}$/), amount: MinorString })).max(50_000),
    drivers: z.array(z.object({ accountId: Id, segment: Id.nullable(), method: z.enum(["run_rate", "growth", "seasonal", "fixed"]), lookbackMonths: z.number().int().min(1).max(24),
      growthPct: z.string().regex(/^-?\d{1,3}(\.\d{1,4})?$/), amount: MinorString, owner: z.string().min(2).max(200), note: z.string().max(500).nullable() })).max(5_000),
    overlays: z.array(z.object({ accountId: Id, segment: Id.nullable(), month: z.string().regex(/^\d{4}-\d{2}$/), amount: MinorString, reason: z.string().min(3).max(500), owner: z.string().min(2).max(200) })).max(5_000),
    linesHash: z.string().length(64) }),
  ForecastExclusionSet: z.object({ exclusionId: Id, bookId: Id, accountId: Id, month: z.string().regex(/^\d{4}-\d{2}$/).nullable(), reason: z.string().min(3).max(500), active: z.boolean() }),
  // FIN-COST-02: variance bridge models (approved formulas' line mapping), runs and their explanations.
  BridgeModelSet: z.object({ modelId: Id, bookId: Id, name: z.string().min(2).max(200),
    lines: z.array(z.object({ lineId: Id, label: z.string().min(1).max(200), kind: z.enum(["revenue", "cost"]), accounts: z.array(Id).min(1).max(200), segment: Id.nullable(),
      family: z.string().max(100).nullable(), unit: z.string().max(40).nullable(), inputUnit: z.string().max(40).nullable() })).min(1).max(500) }),
  BridgeModelDecided: z.object({ modelId: Id, bookId: Id, approved: z.boolean(), note: z.string().max(1000) }),
  BridgeRunPrepared: z.object({ runId: Id, bookId: Id, modelId: Id, versionId: Id, from: IsoDate, to: IsoDate, ledgerSeq: z.number().int().min(0),
    quantities: z.array(z.object({ lineId: Id, budgetQty: z.string().nullable(), actualQty: z.string().nullable(), budgetInput: z.string().nullable(), actualInput: z.string().nullable() })).max(500),
    result: z.any() }),
  BridgeExplained: z.object({ explanationId: Id, bookId: Id, runId: Id, component: z.enum(["volume", "mix", "price", "rate", "efficiency", "other", "unmapped"]), lineId: Id.nullable(),
    text: z.string().min(3).max(2000), evidence: z.string().max(500).nullable() }),
} as const;

/** Stock: items, locations, movements, counts, write-downs and valuation versions (FIN-INV-01..03). Quantities in thousandths of the base unit. */
export const STOCK = {
  StockItemSet: z.object({ itemId: Id, bookId: Id, name: z.string().min(2).max(200), baseUnit: z.string().min(1).max(40), units: z.array(z.object({ unit: z.string().min(1).max(40), factor: z.string().regex(/^\d+(\.\d{1,3})?$/) })).max(20),
    method: z.enum(["fifo", "wavg"]), inventoryAccount: Id, cogsAccount: Id, batchTracked: z.boolean(), category: z.enum(["raw_material", "finished_goods", "stock_in_trade", "stores", "other"]), active: z.boolean() }),
  StockLocationSet: z.object({ locationId: Id, bookId: Id, name: z.string().min(2).max(200), active: z.boolean() }),
  StockMoved: z.object({ moveId: Id, bookId: Id, itemId: Id, kind: z.enum(["receipt", "issue", "transfer", "return_out", "return_in", "adjust_in", "adjust_out", "produce", "consume"]), qty: MinorString, location: Id,
    toLocation: Id.nullable(), batch: Id.nullable(), owned: z.boolean(), value: MinorString.nullable(), ofMove: Id.nullable(), date: IsoDate, reference: z.string().max(500).nullable(),
    journalId: Id.nullable(), unit: z.string().max(40), enteredQty: z.string().max(40), planId: Id.nullable(), counterAccount: Id.nullable() }),
  StockCounted: z.object({ countId: Id, bookId: Id, itemId: Id, location: Id, batch: Id.nullable(), date: IsoDate, countedQty: MinorString, systemQty: MinorString, evidence: z.string().min(3).max(1000) }),
  StockCountPosted: z.object({ countId: Id, bookId: Id, moveId: Id.nullable() }),
  StockWrittenDown: z.object({ writeDownId: Id, bookId: Id, itemId: Id, date: IsoDate, cost: MinorString, nrv: MinorString, provision: MinorString, change: MinorString, reason: z.string().min(3).max(1000),
    journalId: Id, provisionAccount: Id }),
  StockRevalued: z.object({ runId: Id, bookId: Id, date: IsoDate, journalId: Id, moves: z.array(z.object({ moveId: Id, itemId: Id, posted: MinorString, should: MinorString, delta: MinorString })) }),
  // Finished goods (FIN-INV-03 manufacturing): a bill of materials per output item, versioned and effective-dated; each
  // production run consumes components (and absorbs conversion cost) into the output at actual cost.
  StockBomSet: z.object({ bomId: Id, bookId: Id, version: z.number().int().min(1), outputItemId: Id, outputQty: MinorString, effectiveFrom: IsoDate,
    components: z.array(z.object({ itemId: Id, qty: MinorString })).min(1).max(200),
    byProducts: z.array(z.object({ itemId: Id, qty: MinorString, nrvPerUnit: MinorString })).max(20),
    conversionCost: MinorString, note: z.string().max(1000).nullable(), active: z.boolean() }),
  StockProduced: z.object({ runId: Id, bookId: Id, bomId: Id, version: z.number().int().min(1), outputItemId: Id, qty: MinorString, location: Id, date: IsoDate, journalId: Id.nullable(),
    outputMoveId: Id, materials: MinorString, conversion: MinorString, byProducts: MinorString, value: MinorString, reference: z.string().max(500).nullable(),
    components: z.array(z.object({ itemId: Id, moveId: Id, standard: MinorString, actual: MinorString, cost: MinorString })),
    byProductMoves: z.array(z.object({ itemId: Id, moveId: Id, qty: MinorString, value: MinorString })), planId: Id.nullable() }),
} as const;

/** Fund accounting for not-for-profit books: funds, donation receipts, transfers and grant recognitions (FIN-FUND-01..03). */
export const FUNDS = {
  FundSet: z.object({ fundId: Id, bookId: Id, name: z.string().min(2).max(200), kind: z.enum(["unrestricted", "restricted", "endowment"]), purpose: z.string().max(1000).nullable(),
    donor: z.string().max(200).nullable(), startDate: IsoDate, endDate: IsoDate.nullable(), closedOn: IsoDate.nullable(), allowedBanks: z.array(Id).max(10) }),
  DonationReceiptIssued: z.object({ receiptId: Id, bookId: Id, number: z.string().max(40), fiscalYear: z.string().max(20), journalId: Id, donorName: z.string().min(2).max(200), donorPartyId: Id.nullable(),
    pan: z.string().max(10).nullable(), address: z.string().max(500).nullable(), amount: MinorString, mode: z.enum(["cash", "cheque", "bank", "upi", "kind"]), fundId: Id.nullable(), date: IsoDate,
    section80G: z.boolean(), note: z.string().max(500).nullable() }),
  DonationReceiptCancelled: z.object({ receiptId: Id, bookId: Id, reason: z.string().min(3).max(500) }),
  FundMovementRecorded: z.object({ movementId: Id, bookId: Id, kind: z.enum(["transfer", "grant"]), journalId: Id, fromFund: Id, toFund: Id, amount: MinorString, date: IsoDate,
    reason: z.string().max(500), evidence: z.string().max(1000).nullable(), principalReleased: z.boolean(), planId: Id.nullable() }),
} as const;

/**
 * The tenant's exchange rates table (FIN-FX-02..03, modules/rates; stream `<tenant>/fxrates`). A rate is `rate` units
 * of `quote` per one unit of `base` for a date and a type (spot for the day, the month's average, or the closing rate
 * at a period end), with its source. A rate from a trusted feed (policy) is approved as it is recorded; any other is
 * approved by a person other than the one who recorded it. A later rate for the same pair, date and type supersedes
 * the earlier one for new lookups; lines already posted keep the rate they were posted with.
 */
const RateType = z.enum(["spot", "average", "closing"]);
const Ccy = z.string().regex(/^[A-Z]{3}$/);
export const RATES = {
  FxRateRecorded: z.object({ rateId: Id, base: Ccy, quote: Ccy, date: IsoDate, type: RateType, rate: z.string().regex(/^\d{1,9}(\.\d{1,10})?$/),
    source: z.string().min(2).max(200), feed: z.boolean(), approved: z.boolean(), supersedes: Id.nullable() }),
  FxRateApproved: z.object({ rateId: Id }),
  FxRateRejected: z.object({ rateId: Id, reason: z.string().min(3).max(500) }),
  /** Pivot currencies for cross rates, how many days back a spot rate may be used (weekends, holidays) and the trusted feeds. */
  FxPolicySet: z.object({ pivots: z.array(Ccy).max(5), maxAgeDays: z.number().int().min(0).max(31), trustedFeeds: z.array(z.string().min(2).max(60)).max(20) }),
} as const;

/** Borrowings (FIN-CASH-06): loan contracts with their rate, repayment, fees, security and covenants; rate resets; every
 * drawdown, repayment, interest accrual and reclassification recorded with its journal; covenant tests and breach actions. */
const Percent = z.string().regex(/^\d{1,3}(\.\d{1,6})?$/);
export const LOANS = {
  LoanSet: z.object({ loanId: Id, bookId: Id, lender: z.string().min(2).max(200), partyId: Id.nullable(), kind: z.enum(["term_loan", "working_capital"]),
    reference: z.string().max(100).nullable(), sanctionDate: IsoDate, maturityDate: IsoDate, limit: MinorString,
    rate: z.object({ type: z.enum(["fixed", "floating"]), annual: Percent, benchmark: z.string().max(100).nullable(), spread: Percent.nullable() }),
    dayCount: z.enum(["ACT/365", "ACT/360"]),
    repayment: z.object({ method: z.enum(["emi", "equal_principal", "bullet"]), instalments: z.number().int().min(1).max(600), everyMonths: z.number().int().min(1).max(12), firstDue: IsoDate }),
    security: z.string().max(2000).nullable(),
    covenants: z.array(z.object({ covenantId: Id, name: z.string().min(2).max(200), metric: z.string().min(2).max(80), comparator: z.enum(["gte", "lte"]),
      threshold: z.string().regex(/^-?\d+(\.\d{1,6})?$/), everyMonths: z.number().int().min(1).max(12), firstTest: IsoDate, cureDays: z.number().int().min(0).max(365),
      owner: z.string().min(3).max(200), definition: z.string().max(1000).nullable() })).max(20),
    closedOn: IsoDate.nullable() }),
  LoanRateReset: z.object({ loanId: Id, bookId: Id, from: IsoDate, annual: Percent, reason: z.string().min(3).max(500) }),
  LoanMovementRecorded: z.object({ movementId: Id, bookId: Id, loanId: Id, kind: z.enum(["drawdown", "repayment", "interest", "fee", "reclass"]), journalId: Id, date: IsoDate,
    principal: MinorString, interest: MinorString, fee: MinorString, through: IsoDate.nullable(), planId: Id.nullable() }),
  CovenantTested: z.object({ testId: Id, bookId: Id, loanId: Id, covenantId: Id, testDate: IsoDate, value: z.string().nullable(), threshold: z.string(), comparator: z.enum(["gte", "lte"]),
    met: z.boolean().nullable(), headroom: z.string().nullable(), detail: z.string().max(2000), actionId: Id.nullable() }),
  CovenantActionSet: z.object({ actionId: Id, bookId: Id, loanId: Id, covenantId: Id, testDate: IsoDate, owner: z.string().min(3).max(200), due: IsoDate,
    status: z.enum(["open", "cured", "waived"]), note: z.string().max(2000).nullable() }),
} as const;

/** Investments (FIN-INS-01): instruments with classification, holder and custodian; prices with source and time; purchases
 * (each a lot), sales (the lots they consume), income and revaluations recorded with their journal; custodian reconciliations. */
const Units = z.string().regex(/^\d{1,15}(\.\d{1,4})?$/);
const UnitPrice = z.string().regex(/^\d{1,12}(\.\d{1,6})?$/);
export const INVESTMENTS = {
  InstrumentSet: z.object({ instrumentId: Id, bookId: Id, name: z.string().min(2).max(200), isin: z.string().regex(/^[A-Z]{2}[A-Z0-9]{9}\d$/).nullable(),
    kind: z.enum(["equity", "mutual_fund", "bond", "debenture", "fixed_deposit", "other"]), classification: z.enum(["fvtpl", "fvoci", "amortised_cost", "cost", "lower_of_cost_fv"]),
    term: z.enum(["non_current", "current"]), holder: z.string().max(200).nullable(), custodian: z.string().max(200).nullable(), account: z.string().max(100).nullable(),
    priceSource: z.string().max(200).nullable(), maxPriceAgeDays: z.number().int().min(0).max(400), closedOn: IsoDate.nullable() }),
  InvestmentPriceRecorded: z.object({ priceId: Id, bookId: Id, instrumentId: Id, date: IsoDate, price: UnitPrice, source: z.string().min(2).max(200), at: z.string().max(40) }),
  InvestmentMovementRecorded: z.object({ movementId: Id, bookId: Id, instrumentId: Id, kind: z.enum(["purchase", "sale", "income", "revaluation"]), journalId: Id, date: IsoDate,
    quantity: Units, amount: MinorString, cost: MinorString, gain: MinorString, fair: MinorString, oci: MinorString,
    lots: z.array(z.object({ lotId: Id, quantity: Units, cost: MinorString })).max(500), incomeKind: z.enum(["dividend", "interest"]).nullable(), priceId: Id.nullable(), planId: Id.nullable() }),
  CustodianReconciled: z.object({ reconId: Id, bookId: Id, custodian: z.string().min(2).max(200), asOf: IsoDate, matched: z.boolean(),
    lines: z.array(z.object({ instrumentId: Id.nullable(), isin: z.string().nullable(), name: z.string().max(200), bookQuantity: Units, custodianQuantity: Units,
      bookValue: MinorString, custodianValue: MinorString.nullable(), quantityDiff: z.string(), valueDiff: MinorString.nullable() })).max(2000) }),
} as const;

/** Purchasing (FIN-PRC-02/04/05): purchase orders and their approval, cancellations, goods receipts (received, accepted,
 * rejected), supplier invoices matched three ways (held portions kept apart), returns linked to receipt, invoice and the
 * supplier's credit note. Quantities in thousandths of the item's base unit; prices in rupees with up to 4 decimals. */
const Qty3 = MinorString;
const Price4 = z.string().regex(/^\d{1,12}(\.\d{1,4})?$/);
const PoLineRef = z.object({ lineNo: z.number().int().min(1).max(999) });
export const PURCHASING = {
  PurchaseOrderSet: z.object({ poId: Id, bookId: Id, number: z.string().min(1).max(60), partyId: Id, date: IsoDate, currency: z.string().regex(/^[A-Z]{3}$/), creditDays: z.number().int().min(0).max(365),
    lines: z.array(PoLineRef.extend({ itemId: Id.nullable(), description: z.string().min(2).max(300), account: Id.nullable(), location: Id.nullable(), qty: Qty3, unit: z.string().max(40),
      price: Price4, taxRateBp: z.number().int().min(0).max(5000), varianceAccount: Id.nullable(),
      requisition: Id.nullable().optional() })).min(1).max(500),   // FIN-PRC-01: the approved spending request (purchase requisition) the line converts
    freight: MinorString, freightAccount: Id.nullable(),
    rate: z.string().max(40).nullable().optional(),   // a foreign-currency order: the rates table's spot rate on its date (its requisitions are valued at it)
    tolerance: z.object({ basis: z.enum(["unit", "line"]), priceBp: z.number().int().min(0).max(10_000), priceAbs: MinorString, overReceiptBp: z.number().int().min(0).max(10_000) }),
    note: z.string().max(1000).nullable() }),
  PurchaseOrderDecided: z.object({ poId: Id, bookId: Id, approved: z.boolean(), note: z.string().max(1000) }),
  PurchaseLineCancelled: z.object({ poId: Id, bookId: Id, lineNo: z.number().int(), qty: Qty3, reason: z.string().min(3).max(500) }),
  GoodsReceived: z.object({ receiptId: Id, bookId: Id, poId: Id, date: IsoDate, receiver: z.string().min(2).max(200), evidence: z.string().min(2).max(500), journalId: Id.nullable(),
    lines: z.array(PoLineRef.extend({ received: Qty3, accepted: Qty3, rejected: Qty3, moveId: Id.nullable(), value: MinorString, fxValue: MinorString.optional() })).min(1), overReceipt: z.string().max(500).nullable(),
    rate: z.string().max(40).nullable().optional(), planId: Id.nullable() }),   // value in the book's currency; fxValue in the order's, at `rate`
  SupplierInvoiceMatched: z.object({ invoiceId: Id, bookId: Id, poId: Id, number: z.string().min(1).max(60), date: IsoDate, due: IsoDate, journalId: Id.nullable(),
    lines: z.array(PoLineRef.extend({ qty: Qty3, price: Price4, tax: MinorString, status: z.enum(["matched", "held", "approved"]), cleared: MinorString, variance: MinorString, reasons: z.array(z.string()).max(10),
      fx: z.object({ value: MinorString, tax: MinorString }).optional() })).min(1),
    // Amounts in the book's currency; freight and each line's fx in the order's currency, at `rate` (a foreign-currency order).
    freight: MinorString, freightHeld: z.boolean(), approval: z.string().max(500).nullable(), currency: z.string().regex(/^[A-Z]{3}$/).optional(), rate: z.string().max(40).nullable().optional(),
    planId: Id.nullable() }),
  HeldInvoiceReleased: z.object({ invoiceId: Id, bookId: Id, journalId: Id, lineNos: z.array(z.number().int()), freight: z.boolean(), reason: z.string().min(3).max(500), planId: Id.nullable() }),
  GoodsReturned: z.object({ returnId: Id, bookId: Id, poId: Id, lineNo: z.number().int(), date: IsoDate, qty: Qty3, fromUnbilled: Qty3, fromBilled: Qty3,
    receipts: z.array(z.object({ receiptId: Id, moveId: Id.nullable(), qty: Qty3 })), journalId: Id.nullable(), debitNote: z.object({ invoiceId: Id, journalId: Id, amount: MinorString }).nullable(),
    reason: z.string().min(3).max(500), planId: Id.nullable() }),
  SupplierCreditNoteRecorded: z.object({ returnId: Id, bookId: Id, number: z.string().min(1).max(60), date: IsoDate, amount: MinorString }),
} as const;

/** Sales invoicing with GST (FIN-REV-03): the seller's settings, invoices, credit notes, cancellations and e-invoice
 * acknowledgements. Quantities in thousandths of the unit; prices in rupees with up to 4 decimals; amounts in paise. */
const SalesTax = { taxable: MinorString, cgst: MinorString, sgst: MinorString, igst: MinorString };
export const SALES = {
  SalesSettingsSet: z.object({ bookId: Id, gstin: z.string().regex(/^[0-9]{2}[A-Z0-9]{13}$/).nullable(), stateCode: z.string().regex(/^\d{2}$/), legalName: z.string().min(2).max(200),
    invoicePrefix: z.string().min(1).max(5), creditNotePrefix: z.string().min(1).max(5), einvoice: z.boolean(), receivableAccount: Id, revenueAccount: Id, roundOff: z.boolean(),
    hsnDigits: z.union([z.literal(4), z.literal(6)]) }),
  SalesInvoiceIssued: z.object({ invoiceId: Id, bookId: Id, number: z.string().min(1).max(16), fiscalYear: z.string().max(10), seq: z.number().int().min(1), date: IsoDate, dueDate: IsoDate,
    partyId: Id, customerName: z.string().max(200), customerGstin: z.string().max(15).nullable(), placeOfSupply: z.string().regex(/^\d{2}$/),
    supplyType: z.enum(["domestic", "export_lut", "export_igst", "sez_lut", "sez_igst"]), interState: z.boolean(),
    lines: z.array(z.object({ lineNo: z.number().int().min(1).max(999), itemId: Id.nullable(), description: z.string().min(1).max(300), hsn: z.string().regex(/^\d{4,8}$/), qty: Qty3, unit: z.string().max(40),
      price: Price4, discount: MinorString, rateBp: z.number().int().min(0).max(5000), revenueAccount: Id, location: Id.nullable(), moveId: Id.nullable(), cost: MinorString.nullable(), ...SalesTax })).min(1).max(500),
    ...SalesTax, roundOff: MinorString, total: MinorString, journalId: Id, irnRequired: z.boolean(), reference: z.string().max(200).nullable(), planId: Id.nullable(),
    /** FIN-REV-02: billed under a revenue contract: the taxable value went to the contract liability, not to revenue. */
    contractId: Id.nullable().optional() }),
  SalesInvoiceCancelled: z.object({ invoiceId: Id, bookId: Id, date: IsoDate, reason: z.string().min(3).max(500), journalId: Id, returnMoves: z.array(z.object({ lineNo: z.number().int(), moveId: Id })), planId: Id.nullable() }),
  SalesCreditNoteIssued: z.object({ noteId: Id, bookId: Id, number: z.string().min(1).max(16), fiscalYear: z.string().max(10), seq: z.number().int().min(1), invoiceId: Id, date: IsoDate,
    kind: z.enum(["return", "price", "other"]), reason: z.string().min(3).max(500),
    lines: z.array(z.object({ lineNo: z.number().int().min(1), qty: Qty3, moveId: Id.nullable(), cost: MinorString.nullable(), ...SalesTax })).min(1).max(500),
    ...SalesTax, roundOff: MinorString, total: MinorString, journalId: Id, irnRequired: z.boolean(), planId: Id.nullable() }),
  SalesIrnRecorded: z.object({ docId: Id, bookId: Id, kind: z.enum(["invoice", "credit_note"]), irn: z.string().length(64), ackNo: z.string().min(1).max(40), ackDate: IsoDate }),
  /**
   * FIN-REV-01/02 (Ind AS 115 / IFRS 15, simplified): a revenue contract with a customer. Each performance obligation has its
   * own price (excluding GST) and a recognition basis the accounting owner chooses: at a point in time (on delivery or
   * acceptance evidence), straight-line over a service period (equal monthly amounts), or by milestones (each on its own
   * evidence). A second person approves the contract before any revenue is recognised from it. Invoicing never earns
   * revenue: billed amounts sit in the contract liability until the obligation is satisfied; revenue earned before it is
   * billed is a contract asset.
   */
  SalesContractDefined: z.object({ contractId: Id, bookId: Id, partyId: Id, title: z.string().min(2).max(200), reference: z.string().max(200).nullable(),
    start: IsoDate, end: IsoDate, creditLimit: MinorString.nullable(), billingTerms: z.string().max(1000).nullable(), acceptanceTerms: z.string().max(1000).nullable(),
    obligations: z.array(z.object({ obligationId: Id, description: z.string().min(2).max(300), price: MinorString, revenueAccount: Id,
      basis: z.enum(["point_in_time", "straight_line", "milestone"]), start: IsoDate.nullable(), end: IsoDate.nullable(),
      milestones: z.array(z.object({ milestoneId: Id, description: z.string().min(2).max(300), amount: MinorString })).max(100) })).min(1).max(50),
    total: MinorString, basisNote: z.string().min(3).max(1000) }),
  SalesContractApproved: z.object({ contractId: Id, bookId: Id, note: z.string().max(1000).nullable() }),
  SalesPerformanceRecorded: z.object({ evidenceId: Id, contractId: Id, bookId: Id, obligationId: Id, milestoneId: Id.nullable(),
    kind: z.enum(["delivery", "acceptance", "milestone"]), date: IsoDate, evidence: z.string().min(3).max(1000) }),
  SalesRevenueRecognised: z.object({ contractId: Id, bookId: Id, asOf: IsoDate, journalId: Id, planId: Id.nullable(),
    byObligation: z.array(z.object({ obligationId: Id, amount: MinorString })), liability: MinorString, asset: MinorString }),
} as const;

export const ALL_EVENTS = { ...GL, ...PARTY, ...CHANNELS, ...DOCUMENTS, ...AGENT, ...OPS, ...EVIDENCE, ...IDENTITY, ...DREAM, ...CONSOLIDATION, ...CLOSE, ...BANK, ...MIGRATION, ...SUBLEDGER, ...TAX, ...ASSETS, ...CASH, ...PLANNING, ...STOCK, ...FUNDS, ...RATES, ...LOANS, ...INVESTMENTS, ...PURCHASING, ...SALES, ...VALUATION } as const;
export type EventType = keyof typeof ALL_EVENTS;
export type EventData<T extends EventType> = z.infer<(typeof ALL_EVENTS)[T]>;

/** Which module owns (may append) each event type. Enforced by the event store. */
export type Module = "gl" | "channels" | "agent" | "ops" | "evidence" | "identity" | "dream" | "consolidation" | "close" | "bank" | "migration" | "subledger" | "tax" | "assets" | "cash" | "planning" | "stock" | "funds" | "rates" | "loans" | "investments" | "purchasing" | "sales" | "valuation";
export const OWNER: Record<EventType, Module> = Object.fromEntries([
  ...Object.keys(GL).map((k) => [k, "gl"]),
  ...Object.keys(PARTY).map((k) => [k, "gl"]),                  // the GL owns master data (chart and parties)
  ...Object.keys(CHANNELS).map((k) => [k, "channels"]),
  ...Object.keys(DOCUMENTS).map((k) => [k, "channels"]),          // a document is another kind of channel signal
  ...Object.keys(AGENT).map((k) => [k, "agent"]),
  ...Object.keys(OPS).map((k) => [k, "ops"]),
  ...Object.keys(EVIDENCE).map((k) => [k, "evidence"]),
  ...Object.keys(IDENTITY).map((k) => [k, "identity"]),
  ...Object.keys(DREAM).map((k) => [k, "dream"]),
  ...Object.keys(CONSOLIDATION).map((k) => [k, "consolidation"]),
  ...Object.keys(CLOSE).map((k) => [k, "close"]),
  ...Object.keys(BANK).map((k) => [k, "bank"]),
  ...Object.keys(MIGRATION).map((k) => [k, "migration"]),
  ...Object.keys(SUBLEDGER).map((k) => [k, "subledger"]),
  ...Object.keys(TAX).map((k) => [k, "tax"]),
  ...Object.keys(ASSETS).map((k) => [k, "assets"]),
  ...Object.keys(RATES).map((k) => [k, "rates"]),
  ...Object.keys(CASH).map((k) => [k, "cash"]),
  ...Object.keys(PLANNING).map((k) => [k, "planning"]),
  ...Object.keys(STOCK).map((k) => [k, "stock"]),
  ...Object.keys(FUNDS).map((k) => [k, "funds"]),
  ...Object.keys(LOANS).map((k) => [k, "loans"]),
  ...Object.keys(INVESTMENTS).map((k) => [k, "investments"]),
  ...Object.keys(PURCHASING).map((k) => [k, "purchasing"]),
  ...Object.keys(SALES).map((k) => [k, "sales"]),
  ...Object.keys(VALUATION).map((k) => [k, "valuation"]),
]) as Record<EventType, Module>;

export const SCHEMA_VERSION = 1;

/** NATS subject for an event: kuber.<cell>.<module>.<type>.<tenant> */
export const subjectFor = (cellId: string, type: EventType, tenantId: string) =>
  `kuber.${cellId}.${OWNER[type]}.${type}.${tenantId}`;

/** A stored event as consumers see it. */
export interface Envelope<T extends EventType = EventType> {
  eventId: string;
  globalPosition: string;        // bigint as string
  streamId: string;
  streamVersion: number;
  type: T;
  schemaVersion: number;
  data: EventData<T>;
  meta: Meta;
  recordedAt: string;
}

export function validateEvent<T extends EventType>(type: T, data: unknown): EventData<T> {
  const schema = ALL_EVENTS[type];
  if (!schema) throw new Error(`unknown event type ${type}`);
  return schema.parse(data) as EventData<T>;
}
