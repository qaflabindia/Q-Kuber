/**
 * Open items of payables and receivables (FIN-AP-01/03, FIN-REV-04/05), computed from the ledger itself: an item is a
 * control-account line on a trade payables or receivables account that raises what a party owes or is owed; a
 * settlement is a line on the other side. A settlement that names its item (`bill`, checked by the GL) settles that
 * item; one that names none is on account and settles the party's earliest-due items first. What is left of it is
 * an advance (payables) or unapplied cash (receivables), shown separately and never netted into ageing.
 *
 * As-of: only entries dated on or before `asOf` count, so an ageing at a past date is reproducible and excludes
 * later settlements; a reversal counts from its own date. Items in a foreign currency (FIN-GL-04) are kept and
 * settled in that currency; their rupee open amount is the rupee amount in proportion. Pure: no I/O.
 */
import { BILL_DIM, DOC_DIM, DUE_DIM, normalizeDocNo, type BookState } from "@kuber/gl";

export type Side = "payable" | "receivable";
/**
 * FIN-REV-04: a line marked `apply: hold` is unapplied cash kept for investigation: never applied to the oldest items on
 * its own. A later application moves it to named items (a reversing `hold` line and `bill` lines).
 */
export const APPLY_DIM = "apply";
/** The statement tag of each side's trade control accounts (sub-accounts carry it too). */
export const TRADE_TAGS: Record<Side, string> = { receivable: "BS.trade_receivables", payable: "BS.trade_payables" };
/** A control account of the side: marked as that subledger, or (unmarked) mapped to the side's trade line. */
export const isSideAccount = (a: { isControl: boolean; taxonomyTag?: string; subledgerType?: Side }, side: Side) =>
  a.isControl && (a.subledgerType ? a.subledgerType === side : a.taxonomyTag === TRADE_TAGS[side]);
/** Owed amounts are positive: a receivable is a debit, a payable a credit. */
const SIGN: Record<Side, 1n | -1n> = { receivable: 1n, payable: -1n };

export interface SideLine {
  journalId: string; date: string; voucherType: string; narration: string; accountId: string; partyId: string;
  /** Rupee amount, signed so that + raises what is owed and - settles it. */
  inr: bigint;
  /** Amount in the item's currency (= inr for INR), same sign convention. */
  unit: bigint; currency: string;
  bill: string | null; doc: string | null; due: string | null; cash: boolean; hold: boolean;
}

export const BUCKETS = ["not_due", "1-30", "31-60", "61-90", "91-180", "180+"] as const;
export type Bucket = (typeof BUCKETS)[number];

export interface OpenItem {
  itemId: string; journalId: string; accountId: string; partyId: string; side: Side;
  date: string; dueDate: string; voucherType: string; narration: string; docNo: string | null;
  currency: string; amount: string; open: string; inrAmount: string; inrOpen: string;
  againstBill: string; onAccount: string;
  status: "open" | "partly_settled" | "settled";
  daysOverdue: number; bucket: Bucket;
}
/** `held`: unapplied cash kept for investigation (FIN-REV-04); otherwise an advance or on-account amount larger than what is open. */
export interface Unapplied { partyId: string; currency: string; amount: string; inr: string; journals: string[]; held: boolean }

const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 86_400_000;
export const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
export const bucketOf = (daysOverdue: number): Bucket =>
  daysOverdue <= 0 ? "not_due" : daysOverdue <= 30 ? "1-30" : daysOverdue <= 60 ? "31-60" : daysOverdue <= 90 ? "61-90" : daysOverdue <= 180 ? "91-180" : "180+";
export const itemKey = (journalId: string, accountId: string, partyId: string) => `${journalId}:${accountId}:${partyId}`;

/** Lines of one side's trade control accounts as of a date (revaluations excluded: they move no amount between the parties). */
export function sideLines(s: BookState, side: Side, opts: { asOf: string; partyId?: string }): SideLine[] {
  const sign = SIGN[side];
  // A reversal dated on or before as-of cancels its original; a later one does not exist yet.
  const reversal = new Map<string, string>();
  for (const [id, j] of s.journals) if (j.reversedBy) reversal.set(id, j.reversedBy);
  const cancelled = new Set<string>();
  for (const [orig, rev] of reversal) {
    const r = s.journals.get(rev);
    if (r && r.txnDate <= opts.asOf) { cancelled.add(orig); cancelled.add(rev); }
  }
  const out: SideLine[] = [];
  for (const [journalId, j] of s.journals) {
    if (j.txnDate > opts.asOf || cancelled.has(journalId)) continue;
    const cash = j.lines.some((l) => s.accounts.get(l.accountId)?.isCashLike);
    for (const l of j.lines) {
      if (!l.partyId || (opts.partyId && l.partyId !== opts.partyId)) continue;
      const a = s.accounts.get(l.accountId);
      if (!a || !isSideAccount(a, side) || l.fx?.kind === "revaluation") continue;
      const inr = BigInt(l.amount) * sign;
      const fx = l.fx && l.fx.currency !== "INR" ? l.fx : null;
      out.push({ journalId, date: j.txnDate, voucherType: j.voucherType, narration: j.narration, accountId: l.accountId, partyId: l.partyId,
        inr, unit: fx ? BigInt(fx.amount) * sign : inr, currency: fx ? fx.currency : "INR",
        bill: l.dimensions?.[BILL_DIM] ?? null, doc: l.dimensions?.[DOC_DIM] ?? null, due: l.dimensions?.[DUE_DIM] ?? null, cash,
        hold: !l.dimensions?.[BILL_DIM] && l.dimensions?.[APPLY_DIM] === "hold" });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.journalId.localeCompare(b.journalId));
}

/**
 * Open items and unapplied amounts of one side as of a date. `creditDays(partyId, date)`: the party's credit terms in
 * force on the item's date (null: due on the item's date). A line's own due date (DUE_DIM) wins over the terms.
 */
export function openItems(lines: SideLine[], side: Side, asOf: string, creditDays: (partyId: string, date: string) => number | null = () => null):
  { items: OpenItem[]; unapplied: Unapplied[] } {
  type Work = { key: string; l: SideLine; whole: bigint; inrWhole: bigint; left: bigint; against: bigint; fifo: bigint; due: string };
  const raised = new Map<string, Work>();
  for (const l of lines) {
    if (l.bill || l.hold || l.unit <= 0n) continue;
    const key = itemKey(l.journalId, l.accountId, l.partyId);
    const w = raised.get(key);
    if (w) { w.whole += l.unit; w.inrWhole += l.inr; w.left += l.unit; continue; }
    const terms = creditDays(l.partyId, l.date);
    raised.set(key, { key, l, whole: l.unit, inrWhole: l.inr, left: l.unit, against: 0n, fifo: 0n, due: l.due ?? addDays(l.date, terms ?? 0) });
  }
  // Named settlements: the GL keeps them within what is open on their bill.
  for (const l of lines) {
    if (!l.bill) continue;
    const w = raised.get(itemKey(l.bill, l.accountId, l.partyId));
    if (!w) continue;
    const take = -l.unit < w.left ? -l.unit : w.left;   // a settlement is negative; a reversal of one (positive) re-opens it
    w.left -= take; w.against += take;
  }
  // On account: earliest due first, per party and currency.
  const pool = new Map<string, { amount: bigint; inr: bigint; journals: string[]; partyId: string; currency: string }>();
  const held = new Map<string, { amount: bigint; inr: bigint; journals: string[]; partyId: string; currency: string }>();
  for (const l of lines) {
    if (!l.hold) continue;
    const k = `${l.partyId}|${l.currency}`;
    const h = held.get(k) ?? { amount: 0n, inr: 0n, journals: [], partyId: l.partyId, currency: l.currency };
    h.amount += -l.unit; h.inr += -l.inr; h.journals.push(l.journalId); held.set(k, h);
  }
  for (const l of lines) {
    if (l.bill || l.hold || l.unit >= 0n) continue;
    const k = `${l.partyId}|${l.currency}`;
    const p = pool.get(k) ?? { amount: 0n, inr: 0n, journals: [], partyId: l.partyId, currency: l.currency };
    p.amount += -l.unit; p.inr += -l.inr; p.journals.push(l.journalId); pool.set(k, p);
  }
  const ordered = [...raised.values()].sort((a, b) => a.due.localeCompare(b.due) || a.l.date.localeCompare(b.l.date) || a.key.localeCompare(b.key));
  for (const w of ordered) {
    const p = pool.get(`${w.l.partyId}|${w.l.currency}`);
    if (!p || p.amount <= 0n || w.left <= 0n) continue;
    const take = p.amount < w.left ? p.amount : w.left;
    const inrTake = p.amount === 0n ? 0n : (p.inr * take) / p.amount;
    w.left -= take; w.fifo += take; p.amount -= take; p.inr -= inrTake;
  }
  const items: OpenItem[] = ordered.map((w) => {
    const overdue = Math.round(day(asOf) - day(w.due));
    const inrOpen = w.whole === 0n ? 0n : (w.inrWhole * w.left) / w.whole;
    return { itemId: w.key, journalId: w.l.journalId, accountId: w.l.accountId, partyId: w.l.partyId, side,
      date: w.l.date, dueDate: w.due, voucherType: w.l.voucherType, narration: w.l.narration, docNo: w.l.doc,
      currency: w.l.currency, amount: w.whole.toString(), open: w.left.toString(), inrAmount: w.inrWhole.toString(), inrOpen: inrOpen.toString(),
      againstBill: w.against.toString(), onAccount: w.fifo.toString(),
      status: w.left === 0n ? "settled" : w.left === w.whole ? "open" : "partly_settled",
      daysOverdue: w.left === 0n ? 0 : Math.max(0, overdue), bucket: w.left === 0n ? "not_due" : bucketOf(overdue) };
  });
  const unapplied = [...[...pool.values()].map((p) => ({ ...p, held: false })), ...[...held.values()].map((h) => ({ ...h, held: true }))].filter((p) => p.amount > 0n)
    .map((p) => ({ partyId: p.partyId, currency: p.currency, amount: p.amount.toString(), inr: p.inr.toString(), journals: [...new Set(p.journals)], held: p.held }));
  return { items, unapplied };
}

/**
 * FIN-AP-01: items that look like the same document arriving twice without a document number to prove it: same
 * party, side and amount, dated within `days` of each other, where at least one has no document number (two different
 * numbers are two documents; the same number is refused by the GL). Reviewed pairs are left out.
 */
export function possibleDuplicates(items: OpenItem[], reviewed: ReadonlySet<string>, days = 10) {
  const out: { a: OpenItem; b: OpenItem; reason: string }[] = [];
  const byParty = new Map<string, OpenItem[]>();
  for (const it of items) byParty.set(`${it.partyId}|${it.currency}`, [...(byParty.get(`${it.partyId}|${it.currency}`) ?? []), it]);
  for (const list of byParty.values()) {
    for (let i = 0; i < list.length; i++) for (let k = i + 1; k < list.length; k++) {
      const a = list[i]!, b = list[k]!;
      if (a.amount !== b.amount || Math.abs(day(a.date) - day(b.date)) > days) continue;
      if (a.docNo && b.docNo && normalizeDocNo(a.docNo) !== normalizeDocNo(b.docNo)) continue;
      if (reviewed.has(pairKey(a.itemId, b.itemId))) continue;
      out.push({ a, b, reason: `same party and amount ${a.date === b.date ? "on the same day" : `${Math.abs(day(a.date) - day(b.date))} day(s) apart`}${a.docNo || b.docNo ? ", and only one carries a document number" : ", neither with a document number"}` });
    }
  }
  return out;
}
export const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

export interface AgeingRow { partyId: string; buckets: Record<Bucket, string>; total: string; overdue: string; disputed: string; held: string; unapplied: string }

/**
 * FIN-AP-03: ageing by due date in rupees. Disputed and held amounts stay in their buckets (a dispute or a payment
 * hold never hides a balance) and are also shown separately; unapplied amounts (advances, unapplied cash) are listed
 * beside the buckets, not netted into them.
 */
export function ageing(items: OpenItem[], unapplied: Unapplied[], disputed: ReadonlyMap<string, bigint>, heldParties: ReadonlySet<string>): { rows: AgeingRow[]; totals: AgeingRow } {
  const rows = new Map<string, { b: Record<Bucket, bigint>; disputed: bigint; held: bigint; unapplied: bigint }>();
  const row = (p: string) => rows.get(p) ?? (rows.set(p, { b: Object.fromEntries(BUCKETS.map((x) => [x, 0n])) as Record<Bucket, bigint>, disputed: 0n, held: 0n, unapplied: 0n }), rows.get(p)!);
  for (const it of items) {
    if (it.status === "settled") continue;
    const r = row(it.partyId), open = BigInt(it.inrOpen);
    r.b[it.bucket] += open;
    const d = disputed.get(it.itemId) ?? 0n;
    r.disputed += d > open ? open : d;
    if (heldParties.has(it.partyId)) r.held += open;
  }
  for (const u of unapplied) row(u.partyId).unapplied += BigInt(u.inr);
  const fmt = (partyId: string, r: { b: Record<Bucket, bigint>; disputed: bigint; held: bigint; unapplied: bigint }): AgeingRow => {
    const total = BUCKETS.reduce((a, k) => a + r.b[k], 0n);
    return { partyId, buckets: Object.fromEntries(BUCKETS.map((k) => [k, r.b[k].toString()])) as Record<Bucket, string>, total: total.toString(),
      overdue: (total - r.b.not_due).toString(), disputed: r.disputed.toString(), held: r.held.toString(), unapplied: r.unapplied.toString() };
  };
  const all = { b: Object.fromEntries(BUCKETS.map((x) => [x, 0n])) as Record<Bucket, bigint>, disputed: 0n, held: 0n, unapplied: 0n };
  for (const r of rows.values()) { for (const k of BUCKETS) all.b[k] += r.b[k]; all.disputed += r.disputed; all.held += r.held; all.unapplied += r.unapplied; }
  return { rows: [...rows.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([p, r]) => fmt(p, r)), totals: fmt("*", all) };
}

export interface StatementLine { docNo: string | null; date: string; amount: string; kind: "invoice" | "credit" | "payment" | "other"; reference?: string }

/**
 * FIN-AP-03: reconcile a party's own statement to our open items by document, not by total. Statement amounts use the
 * same sign as ours (+ = what the party says is owed). An invoice or credit on the statement is matched to our item with
 * the same normalised document number; a payment by its reference to one of our settlement journals' document numbers,
 * else left to the totals. Differences are listed; each becomes a case.
 */
export function reconcileStatement(lines: StatementLine[], items: OpenItem[], settlementsByDoc: ReadonlyMap<string, bigint>) {
  const ours = new Map<string, OpenItem>();
  for (const it of items) if (it.docNo) ours.set(normalizeDocNo(it.docNo), it);
  const matched: { docNo: string; itemId: string; amount: string }[] = [];
  const differences: { kind: "missing_in_books" | "missing_in_statement" | "amount_differs"; docNo: string | null; itemId: string | null; statementAmount: string | null; bookAmount: string | null }[] = [];
  const seen = new Set<string>();
  for (const l of lines) {
    if (l.kind === "payment" || l.kind === "other" || !l.docNo) continue;
    const key = normalizeDocNo(l.docNo), it = ours.get(key);
    seen.add(key);
    // A credit on the statement shows as negative; ours is a separate item raised on the other side only when we booked it as one.
    const theirs = BigInt(l.amount);
    if (!it) { if (!settlementsByDoc.has(key)) differences.push({ kind: "missing_in_books", docNo: l.docNo, itemId: null, statementAmount: l.amount, bookAmount: null }); continue; }
    if (BigInt(it.inrAmount) !== theirs) differences.push({ kind: "amount_differs", docNo: l.docNo, itemId: it.itemId, statementAmount: l.amount, bookAmount: it.inrAmount });
    else matched.push({ docNo: l.docNo, itemId: it.itemId, amount: l.amount });
  }
  for (const it of items) {
    if (it.status === "settled" || !it.docNo || seen.has(normalizeDocNo(it.docNo))) continue;
    differences.push({ kind: "missing_in_statement", docNo: it.docNo, itemId: it.itemId, statementAmount: null, bookAmount: it.inrOpen });
  }
  return { matched, differences };
}
