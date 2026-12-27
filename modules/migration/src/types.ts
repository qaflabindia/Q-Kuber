/**
 * The common shape every source adapter produces (Tally XML, Zoho Books CSV, the generic CSV
 * template). Amounts are paise as decimal strings, debit positive; dates are real calendar dates.
 * Every record carries its provenance: the SHA-256 of the file it came from and its row (a CSV
 * data row, or the ordinal of the XML element of that kind in the file).
 */
import type { BankDetails } from "@kuber/contracts";

export type SourceSystem = "tally" | "zoho" | "csv";
export type Nature = "asset" | "liability" | "equity" | "income" | "expense";
export type PartyRole = "customer" | "vendor";
/** Inventory categories (FIN-MIG-01): what a project may take in scope. */
export const INVENTORY = ["masters", "opening_balances", "open_items", "tax", "stock", "assets", "commitments", "history"] as const;
export type InventoryCategory = (typeof INVENTORY)[number];

export interface Prov { file: string; row: number }

/** A ledger / account of the source chart (a Tally ledger or group-level ledger, a Zoho account). */
/** What a tax ledger (Tally Duties & Taxes) says about itself. Rates are percent as written ("9", "2.5"). */
export interface SrcTax { type: "gst" | "tds" | "tcs" | "other"; head: "cgst" | "sgst" | "igst" | "cess" | null; ratePct: string | null; nature: string | null }
export interface SrcAccount extends Prov {
  key: string; name: string; group: string | null; code?: string;
  /** Tax setup, for ledgers in Duties & Taxes. */
  tax?: SrcTax;
  /** Nature from the source's group or type, when it can be told. */
  nature: Nature | null;
  /** A party ledger (Tally Sundry Debtors / Creditors): its lines go to a control account with the party. */
  party: PartyRole | null;
  /** A bank ledger (Tally Bank Accounts, Zoho type Bank): bank coverage is checked for it. */
  bank: boolean;
  /** The source's receivable or payable control account (Zoho Accounts Receivable/Payable): split by party through open items. */
  control?: "receivable" | "payable";
  /** The source's own permanent id (Tally GUID). `key` stays the project's stable identifier; a rename changes `name`, never `key`. */
  guid?: string;
  /** Earlier names of this account (a rename in the source), kept so older records and files still resolve. */
  aliases?: string[];
}
export interface SrcGroup extends Prov { name: string; parent: string | null }
export interface SrcParty extends Prov {
  key: string; name: string; kind: PartyRole | "both";
  /** The source ledger of this party (Tally), or the source's receivable/payable account (Zoho). */
  ledgerKey: string | null;
  gstin?: string; pan?: string; creditDays?: number;
  /** GST registration as Tally records it, the party's state, and whether TDS applies to payments to it. */
  gstType?: "regular" | "composition" | "unregistered" | "consumer" | "other"; state?: string; tdsApplicable?: boolean;
  /** Beneficiary bank details: sealed at rest, and registered only through the party master's maker-checker. */
  bank?: BankDetails;
}
/** The source balance of one ledger at the cut-off (debit positive). */
export interface SrcBalance extends Prov { accountKey: string; amount: string }
/** One open receivable or payable (bill-wise) at the cut-off. amount: debit positive (receivable > 0, payable < 0). */
export interface SrcOpenItem extends Prov {
  key: string; partyKey: string; docNo: string; docDate: string; dueDate: string | null; amount: string; kind: "receivable" | "payable";
  /** Carried on account (the party's balance not allocated to bills). */
  onAccount?: boolean;
}
export interface SrcVoucherLine { accountKey: string; partyKey?: string; amount: string;
  /** Bill-wise allocations (Tally): New Ref / Agst Ref by bill name, debit positive. */
  bills?: { name: string; type: string; amount: string }[] }
/** One item line of a voucher (Tally inventory entry), one per godown and batch it names: quantity and amount are positive, direction is the source's own sign. */
export interface SrcVoucherItem {
  item: string; godown: string | null; batch: string | null; quantity: string; unit: string | null; amount: string;
  /** The ledger the line's value was booked to (the sales or purchase ledger of its accounting allocation). */
  ledgerKey: string | null; deemedPositive: boolean;
}
/** Why a source voucher is not posted (FIN-MIG-01). Everything but "none" keeps the voucher out of the books and is listed in the inventory. */
export const EXCLUDE_REASONS = ["cancelled", "deleted", "optional", "memorandum", "postdated", "reversing", "non_accounting", "unknown_type"] as const;
export type ExcludeReason = (typeof EXCLUDE_REASONS)[number];
/** A voucher type master (Tally): a user-defined type and the type it derives from. */
export interface SrcVoucherType extends Prov { name: string; parent: string | null }
export interface SrcVoucher extends Prov {
  /** Stable source key: Tally GUID, Zoho invoice/bill id. */
  key: string; number: string; type: string; date: string; narration: string; lines: SrcVoucherLine[];
  /** Stock item lines, when the voucher carries any (Tally). */
  items?: SrcVoucherItem[];
  /** True when the voucher does not post: cancelled, or excluded for any reason in `excluded`. Every consumer checks this one flag. */
  cancelled: boolean;
  /** Why it does not post, when it does not. */
  excluded?: ExcludeReason;
  /** The source's change counter (Tally ALTERID): grows each time the voucher is edited. */
  alterId?: string;
  /** A type the file did not define and that is not a known base type: settled against earlier files by `reconcileTally`. */
  typeUnresolved?: boolean;
  /** Kind of external document the source issued (sales invoice, payment), for the external-document register. */
  external?: "invoice" | "bill" | "payment" | "receipt" | null;
}
/** A trial balance the source reported (Tally Trial Balance report, Zoho TB export), per ledger, debit positive. */
export interface SrcTb { file: string; asOf: string | null; rows: (Prov & { accountKey: string; amount: string })[] }
/** What a stock item carries beyond its name and totals: units, cost formula, and its quantity and value by godown and batch. */
export interface StockDetail {
  parent: string | null; baseUnit: string | null;
  /** Other units, each with how many base units one of it holds (a decimal string, up to 3 places). */
  units: { unit: string; factor: string }[];
  costing: "fifo" | "wavg" | null; costingText: string | null; hsn: string | null;
  /** Opening stock by place. A null godown or batch is Tally's default ("Main Location", "Primary Batch"). Values are debit-positive paise. */
  allocations: { godown: string | null; batch: string | null; quantity: string; unit: string | null; value: string | null; expiry: string | null }[];
  /** Position at the end of the file's period, when the export states one (a comparison file): the item's, then by godown and batch. */
  closing?: { quantity: string | null; value: string | null; allocations: { godown: string | null; batch: string | null; quantity: string; value: string | null }[] };
}
/** Tax registrations, stock, fixed assets and commitments: inventoried and tied to the GL, not posted. */
export interface SrcSchedule extends Prov {
  kind: "tax" | "stock" | "assets" | "commitments"; key: string; name: string; accountKey: string | null;
  quantity: string | null; value: string | null;
  /** Stock items only (Tally): units, cost formula, godowns and batches. */
  stock?: StockDetail;
}

export interface SourceFile { hash: string; name: string; bytes: number; kinds: string[]; purpose: "source" | "delta" | "comparison"; asOf: string | null }

export interface Extract {
  system: SourceSystem;
  files: SourceFile[];
  groups: SrcGroup[];
  accounts: SrcAccount[];
  parties: SrcParty[];
  /** Ledger opening balances as the source states them (Tally: at the start of its books; Zoho/CSV: at the cut-off). */
  openingBalances: SrcBalance[];
  /**
   * When `openingBalances` apply: "cutoff" (the balances ARE the cut-off trial balance), or
   * "books_start" (Tally ledger masters: the cut-off balance adds the vouchers dated on or before the cut-off).
   */
  openingAsOf: "cutoff" | "books_start";
  openItems: SrcOpenItem[];
  vouchers: SrcVoucher[];
  trialBalances: SrcTb[];
  schedules: SrcSchedule[];
  /** Voucher type masters (Tally). Optional: files stored before they were read have none. */
  voucherTypes?: SrcVoucherType[];
  /** Accounts the source renamed since an earlier file of the project. */
  renames?: { key: string; from: string; to: string }[];
  problems: string[];
}

export const emptyExtract = (system: SourceSystem): Extract => ({ system, files: [], groups: [], accounts: [], parties: [], openingBalances: [], openingAsOf: system === "tally" ? "books_start" : "cutoff",
  openItems: [], vouchers: [], trialBalances: [], schedules: [], problems: [] });

export class MigrationError extends Error {
  constructor(public code: string, message: string, public status = 409, public detail?: unknown) { super(message); }
}
