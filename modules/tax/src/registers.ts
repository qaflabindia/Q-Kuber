/**
 * Tax registers computed from the ledger (FIN-TAX-02/03), pure: the invoice-level input and output GST schedules, the
 * GSTR-2B reconciliation with an explicit status for every invoice, the TDS ledger (deductions by party, section and
 * month, and deposits), and the figures each return is built from. Every total is bridged to the GL account it comes
 * from, so a difference is listed rather than absorbed.
 */
import { BILL_DIM, DOC_DIM, normalizeDocNo, type BookState, type JournalRecord } from "@kuber/gl";
import type { Account } from "@kuber/contracts";

export const TDS_PAYABLE = "TDSPAY", ITC_REVERSED = "ITCREV";
/** Line dimensions of tax postings: the section, the journal a deduction or reversal is for, and its base. */
export const TDS_DIM = "tds", TDS_FOR_DIM = "tdsfor", TDS_BASE_DIM = "tdsbase", TDS_ADVANCE_DIM = "tdsadv", TDS_ADJUSTED_DIM = "tdsadj", TDS_PERIOD_DIM = "tdsperiod", ITC_DIM = "itc";

const isGst = (a: Account | undefined) => !!a && /gst|itc/i.test(`${a.accountId} ${a.name}`) && a.accountId !== ITC_REVERSED;
/** GST input credit accounts: statutory receivables named GST or ITC. */
export const isGstInput = (a: Account | undefined) => !!a && a.taxonomyTag === "BS.statutory_receivables" && isGst(a);
/** GST output accounts: statutory dues named GST. */
export const isGstOutput = (a: Account | undefined) => !!a && a.taxonomyTag === "BS.statutory_dues" && isGst(a) && a.accountId !== TDS_PAYABLE;

export const monthOf = (iso: string) => iso.slice(0, 7);
export const periodRange = (period: string) => {
  if (/^\d{4}-\d{2}$/.test(period)) { const [y, m] = period.split("-").map(Number) as [number, number]; return { from: `${period}-01`, to: new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10) }; }
  const q = /^(\d{4})-Q([1-4])$/.exec(period);   // Indian financial-year quarter: Q1 = April to June of FY starting in that year
  if (q) { const y = Number(q[1]), n = Number(q[2]); const sm = 4 + (n - 1) * 3, sy = sm > 12 ? y + 1 : y, m0 = ((sm - 1) % 12) + 1;
    return { from: `${sy}-${String(m0).padStart(2, "0")}-01`, to: new Date(Date.UTC(sy, m0 + 2, 0)).toISOString().slice(0, 10) }; }
  throw new Error(`a period is YYYY-MM or YYYY-Q1..Q4: ${period}`);
};

/** Journals that count: neither reversed nor a reversal (a reversal cancels both). */
export function live(s: BookState): [string, JournalRecord][] {
  const reversals = new Set<string>();
  for (const j of s.journals.values()) if (j.reversedBy) reversals.add(j.reversedBy);
  return [...s.journals].filter(([id, j]) => !j.reversedBy && !reversals.has(id));
}

export interface GstInvoice {
  journalId: string; date: string; partyId: string | null; gstin: string | null; docNo: string | null; taxable: string; tax: string; total: string; side: "input" | "output";
}

/** Invoice-level GST schedule of one side for a date range: each journal with GST lines, its party, document number and values. */
export function gstSchedule(s: BookState, side: "input" | "output", range: { from: string; to: string }, gstinOf: (partyId: string) => string | null): GstInvoice[] {
  const out: GstInvoice[] = [];
  for (const [journalId, j] of live(s)) {
    if (j.txnDate < range.from || j.txnDate > range.to) continue;
    const taxLines = j.lines.filter((l) => (side === "input" ? isGstInput : isGstOutput)(s.accounts.get(l.accountId)) && !l.dimensions?.[ITC_DIM]);
    if (!taxLines.length) continue;
    const tax = taxLines.reduce((a, l) => a + BigInt(l.amount), 0n) * (side === "input" ? 1n : -1n);
    if (tax <= 0n) continue;   // a reversal of credit or a payment of tax is not an invoice
    const party = j.lines.find((l) => l.partyId && s.accounts.get(l.accountId)?.isControl && !l.dimensions?.[BILL_DIM]);
    const total = party ? (side === "input" ? -BigInt(party.amount) : BigInt(party.amount)) : 0n;
    const cash = j.lines.filter((l) => s.accounts.get(l.accountId)?.isCashLike).reduce((a, l) => a + BigInt(l.amount), 0n);
    const gross = total !== 0n ? total : side === "input" ? -cash : cash;
    out.push({ journalId, date: j.txnDate, partyId: party?.partyId ?? null, gstin: party?.partyId ? gstinOf(party.partyId) : null, docNo: party?.dimensions?.[DOC_DIM] ?? null,
      taxable: (gross - tax).toString(), tax: tax.toString(), total: gross.toString(), side });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.journalId.localeCompare(b.journalId));
}

export type ItcStatus = "matched" | "amount_mismatch" | "missing_in_2b" | "missing_in_books" | "timing" | "duplicate" | "ineligible" | "not_available";
export interface ItcRow {
  status: ItcStatus; journalId: string | null; date: string; supplierGstin: string | null; docNo: string | null; bookTax: string; returnTax: string | null; detail: string;
  /** FIN-TAX-02: what may be claimed this period (eligible and available and agreed), what is held, and what is reversed. */
  claimable: string;
}
export interface Gstr2bLineIn { supplierGstin: string; docNo: string; date: string; taxable: string; tax: string; itcAvailable: boolean; period: string }

/**
 * FIN-TAX-02: the input invoices of a period against GSTR-2B. Eligibility (a person's decision, e.g. blocked credit)
 * and availability (the supplier reported it) are separate: an invoice is claimable only when eligible, in GSTR-2B
 * with the same tax (₹1 tolerance), and not already reversed. An invoice in another period's 2B is a timing
 * difference; one listed twice is a duplicate; 2B lines with no invoice in the books are missing in books.
 */
export function reconcile2b(books: GstInvoice[], period: string, imported: Gstr2bLineIn[], decisions: ReadonlyMap<string, { eligible: boolean; reason: string }>,
                            booksElsewhere: GstInvoice[] = []): { rows: ItcRow[]; totals: Record<string, string> } {
  const key = (gstin: string | null, doc: string | null) => (gstin && doc ? `${gstin}|${normalizeDocNo(doc)}` : null);
  const ours = imported.filter((l) => l.period === period), others = imported.filter((l) => l.period !== period);
  const byKey = new Map<string, Gstr2bLineIn[]>();
  for (const l of ours) { const k = key(l.supplierGstin, l.docNo)!; byKey.set(k, [...(byKey.get(k) ?? []), l]); }
  const otherKeys = new Set(others.map((l) => key(l.supplierGstin, l.docNo)));
  const bookKeys = new Map<string, number>();
  for (const b of books) { const k = key(b.gstin, b.docNo); if (k) bookKeys.set(k, (bookKeys.get(k) ?? 0) + 1); }
  const elsewhere = new Set(booksElsewhere.map((b) => key(b.gstin, b.docNo)).filter(Boolean));
  const rows: ItcRow[] = [];
  const used = new Set<string>();
  for (const b of books) {
    const k = key(b.gstin, b.docNo), d = decisions.get(b.journalId);
    const base = { journalId: b.journalId, date: b.date, supplierGstin: b.gstin, docNo: b.docNo, bookTax: b.tax };
    if (d && !d.eligible) { rows.push({ ...base, status: "ineligible", returnTax: null, detail: d.reason, claimable: "0" }); if (k) used.add(k); continue; }
    if (!k) { rows.push({ ...base, status: "missing_in_2b", returnTax: null, detail: b.gstin ? "no document number on the bill" : "the supplier has no GSTIN in the party master", claimable: "0" }); continue; }
    if ((bookKeys.get(k) ?? 0) > 1) { rows.push({ ...base, status: "duplicate", returnTax: null, detail: "the same supplier document is in the books more than once", claimable: "0" }); used.add(k); continue; }
    const hit = byKey.get(k);
    if (!hit) {
      rows.push({ ...base, status: otherKeys.has(k) ? "timing" : "missing_in_2b", returnTax: null,
        detail: otherKeys.has(k) ? "reported by the supplier in another period's GSTR-2B" : "not reported by the supplier: credit held", claimable: "0" });
      continue;
    }
    used.add(k);
    if (hit.length > 1) { rows.push({ ...base, status: "duplicate", returnTax: hit.reduce((a, l) => a + BigInt(l.tax), 0n).toString(), detail: "listed more than once in GSTR-2B", claimable: "0" }); continue; }
    const l = hit[0]!, diff = BigInt(l.tax) - BigInt(b.tax);
    if (!l.itcAvailable) { rows.push({ ...base, status: "not_available", returnTax: l.tax, detail: "GSTR-2B marks the credit as not available", claimable: "0" }); continue; }
    if (diff > 100n || diff < -100n) { rows.push({ ...base, status: "amount_mismatch", returnTax: l.tax, detail: `GSTR-2B shows ${diff > 0n ? "more" : "less"} tax by ${diff < 0n ? -diff : diff} paise`, claimable: (BigInt(l.tax) < BigInt(b.tax) ? l.tax : b.tax) }); continue; }
    rows.push({ ...base, status: "matched", returnTax: l.tax, detail: "", claimable: b.tax });
  }
  for (const [k, ls] of byKey) {
    if (used.has(k)) continue;
    for (const l of ls) rows.push({ status: elsewhere.has(k) ? "timing" : "missing_in_books", journalId: null, date: l.date, supplierGstin: l.supplierGstin, docNo: l.docNo, bookTax: "0", returnTax: l.tax,
      detail: elsewhere.has(k) ? "in the books in another period" : "in GSTR-2B but not in the books: get the bill or ask the supplier", claimable: "0" });
  }
  const sum = (f: (r: ItcRow) => boolean, v: (r: ItcRow) => string) => rows.filter(f).reduce((a, r) => a + BigInt(v(r)), 0n).toString();
  const totals: Record<string, string> = { books: sum(() => true, (r) => r.bookTax), claimable: sum(() => true, (r) => r.claimable), return2b: sum((r) => r.returnTax !== null, (r) => r.returnTax!) };
  for (const s of ["matched", "amount_mismatch", "missing_in_2b", "missing_in_books", "timing", "duplicate", "ineligible", "not_available"] as ItcStatus[]) totals[s] = sum((r) => r.status === s, (r) => r.bookTax);
  return { rows, totals };
}

/** Net movement of a set of accounts in a date range, debit positive. */
export function movement(s: BookState, pick: (a: Account | undefined) => boolean, range: { from: string; to: string }) {
  let n = 0n;
  for (const [, j] of live(s)) {
    if (j.txnDate < range.from || j.txnDate > range.to) continue;
    for (const l of j.lines) if (pick(s.accounts.get(l.accountId))) n += BigInt(l.amount);
  }
  return n;
}

export interface TdsEntry { journalId: string; date: string; partyId: string; section: string; base: string; tds: string; for: string | null; advance: boolean; adjusted: string; period: string }
export interface TdsDeposit { journalId: string; date: string; partyId: string; section: string; amount: string; period: string }

/** FIN-TAX-03: every deduction (a credit to TDS payable) and deposit (a debit) by party, section and month of deduction. */
export function tdsLedger(s: BookState): { deductions: TdsEntry[]; deposits: TdsDeposit[] } {
  const deductions: TdsEntry[] = [], deposits: TdsDeposit[] = [];
  for (const [journalId, j] of live(s)) {
    for (const l of j.lines) {
      if (l.accountId !== TDS_PAYABLE || !l.partyId) continue;
      const d = l.dimensions ?? {}, amt = BigInt(l.amount);
      if (amt < 0n) deductions.push({ journalId, date: j.txnDate, partyId: l.partyId, section: d[TDS_DIM] ?? "?", base: d[TDS_BASE_DIM] ?? "0", tds: (-amt).toString(),
        for: d[TDS_FOR_DIM] ?? null, advance: d[TDS_ADVANCE_DIM] === "yes", adjusted: d[TDS_ADJUSTED_DIM] ?? "0", period: monthOf(j.txnDate) });
      else deposits.push({ journalId, date: j.txnDate, partyId: l.partyId, section: d[TDS_DIM] ?? "?", amount: amt.toString(), period: d[TDS_PERIOD_DIM] ?? monthOf(j.txnDate) });
    }
  }
  return { deductions, deposits };
}

/** The due date of a TDS deposit for deductions of `period` (YYYY-MM): the 7th of the next month; 30 April for March (Income-tax Rules r.30). */
export function tdsDueDate(period: string, depositDay = 7) {
  const [y, m] = period.split("-").map(Number) as [number, number];
  if (m === 3) return `${y}-04-30`;
  const ny = m === 12 ? y + 1 : y, nm = m === 12 ? 1 : m + 1;
  return `${ny}-${String(nm).padStart(2, "0")}-${String(depositDay).padStart(2, "0")}`;
}
