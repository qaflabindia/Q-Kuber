/**
 * Purchasing (FIN-PRC-02/04/05): one stream per book (`<tenant>/purchasing/<book>`).
 *
 *   Order      supplier, lines (a stock item at a location, or a non-stock purchase to an account), quantity, unit
 *              price, tax rate and the account a price difference goes to; agreed freight; tolerances (price per unit or
 *              per extended line, as a percentage and an amount; over-receipt). Approved by someone other than its
 *              preparer before anything is received against it; unreceived quantity can be cancelled with a reason.
 *   Quantities per line, independently: ordered, cancelled, received, accepted, rejected, returned, billed, held.
 *   Receipt    accepted goods at the order price: Dr inventories (a stock movement) or the line's account, Cr goods
 *              received not invoiced (GRNI); rejected goods are recorded with the receipt and never valued.
 *   Invoice    three-way match per line: quantity against what is accepted and not yet billed or held (a receipt is never
 *              billed twice), price against the order within tolerance, tax against the rate, currency against the order,
 *              freight against what was agreed. Matched lines clear GRNI at the order price, the difference goes to the
 *              line's variance account, and the supplier is credited; lines outside tolerance are held apart, unposted,
 *              until released, or approved in the same plan by its checker.
 *   Return     against the line's receipts, oldest first, never more than accepted and still in stock: what is not yet
 *              billed clears GRNI; what is billed becomes a debit note against the invoice, and the supplier's credit
 *              note is recorded against it.
 * Every journal line carries po=<order> and poline=<line>, so GRNI by order line is read from the ledger.
 */
import type { TransactionSql } from "postgres";
import { CURRENCY_EXPONENT, divRound, stableId, toBookMinor, type Account, type Envelope, type EventData } from "@kuber/contracts";
import type { EventStore, ModuleGuard } from "@kuber/eventstore";
import type { BookState, GeneralLedger } from "@kuber/gl";

export class PurchasingError extends Error {
  constructor(public code: string, message: string, public status = 409) { super(message); }
}
export const purchasingStream = (tenant: string, book: string) => `${tenant}/purchasing/${book}`;
export const PO_DIM = "po", LINE_DIM = "poline";
export const GRNI = "GRNI", PPV = "PPV", FREIGHT = "FREIGHTIN", GST_INPUT = "GSTIN";
const acct = (accountId: string, name: string, nature: Account["nature"], taxonomyTag: string): Account =>
  ({ accountId, name, nature, taxonomyTag, isGroupAccount: false, isContra: false, isControl: false, isCashLike: false, requiredDims: [] });
export const PURCHASING_ACCOUNTS: Record<string, Account> = {
  [GRNI]: acct(GRNI, "Goods received not invoiced", "liability", "BS.other_current_liabilities"),
  [PPV]: acct(PPV, "Purchase price variance", "expense", "PL.cogs"),
  [FREIGHT]: acct(FREIGHT, "Freight inward", "expense", "PL.cogs"),
  [GST_INPUT]: acct(GST_INPUT, "GST input credit", "asset", "BS.statutory_receivables"),
};

export type Order = Omit<EventData<"PurchaseOrderSet">, "bookId"> & { status: "draft" | "approved" | "rejected"; preparedBy: string; decidedBy: string | null; decisionNote: string | null };
export type OrderLine = Order["lines"][number];
type Receipt = EventData<"GoodsReceived"> & { by: string };
type Invoice = EventData<"SupplierInvoiceMatched"> & { by: string; released: { journalId: string; lineNos: number[]; freight: boolean; reason: string } | null };
type Return = EventData<"GoodsReturned"> & { by: string; creditNote: { number: string; date: string; amount: string } | null };
export interface PurchasingState { version: number; orders: Map<string, Order>; cancels: (EventData<"PurchaseLineCancelled"> & { by: string })[]; receipts: Receipt[]; invoices: Map<string, Invoice>; returns: Map<string, Return> }
const empty = (): PurchasingState => ({ version: 0, orders: new Map(), cancels: [], receipts: [], invoices: new Map(), returns: new Map() });

function evolve(s: PurchasingState, e: Envelope): PurchasingState {
  const n = { ...s, version: e.streamVersion }, by = e.meta.principal;
  switch (e.type) {
    case "PurchaseOrderSet": { const { bookId: _b, ...d } = e.data as EventData<"PurchaseOrderSet">; n.orders = new Map(s.orders).set(d.poId, { ...d, status: "draft", preparedBy: by, decidedBy: null, decisionNote: null }); break; }
    case "PurchaseOrderDecided": { const d = e.data as EventData<"PurchaseOrderDecided">, o = s.orders.get(d.poId);
      if (o) n.orders = new Map(s.orders).set(d.poId, { ...o, status: d.approved ? "approved" : "rejected", decidedBy: by, decisionNote: d.note }); break; }
    case "PurchaseLineCancelled": n.cancels = [...s.cancels, { ...(e.data as EventData<"PurchaseLineCancelled">), by }]; break;
    case "GoodsReceived": n.receipts = [...s.receipts, { ...(e.data as EventData<"GoodsReceived">), by }]; break;
    case "SupplierInvoiceMatched": { const d = e.data as EventData<"SupplierInvoiceMatched">; n.invoices = new Map(s.invoices).set(d.invoiceId, { ...d, by, released: null }); break; }
    case "HeldInvoiceReleased": { const d = e.data as EventData<"HeldInvoiceReleased">, i = s.invoices.get(d.invoiceId);
      if (i) n.invoices = new Map(s.invoices).set(d.invoiceId, { ...i, released: { journalId: d.journalId, lineNos: d.lineNos, freight: d.freight, reason: d.reason } }); break; }
    case "GoodsReturned": { const d = e.data as EventData<"GoodsReturned">; n.returns = new Map(s.returns).set(d.returnId, { ...d, by, creditNote: null }); break; }
    case "SupplierCreditNoteRecorded": { const d = e.data as EventData<"SupplierCreditNoteRecorded">, r = s.returns.get(d.returnId);
      if (r) n.returns = new Map(s.returns).set(d.returnId, { ...r, creditNote: { number: d.number, date: d.date, amount: d.amount } }); break; }
  }
  return n;
}
export async function purchasingState(store: EventStore, tenant: string, book: string, tx?: TransactionSql) {
  return (await store.readStream(tenant, purchasingStream(tenant, book), 0, tx)).reduce(evolve, empty());
}

// ---------------------------------------------------------------- quantities and money
export const milli = (q: string) => { const m = /^(\d{1,12})(?:\.(\d{1,3}))?$/.exec(q); if (!m) throw new RangeError(`not a quantity: ${q}`); return BigInt(m[1]!) * 1000n + BigInt((m[2] ?? "").padEnd(3, "0")); };
export const qtyText = (m: bigint) => { const a = m < 0n ? -m : m, f = String(a % 1000n).padStart(3, "0").replace(/0+$/, ""); return `${m < 0n ? "-" : ""}${a / 1000n}${f ? `.${f}` : ""}`; };
export const p4 = (p: string) => { const m = /^(\d{1,12})(?:\.(\d{1,4}))?$/.exec(p); if (!m) throw new RangeError(`not a price: ${p}`); return BigInt(m[1]!) * 10_000n + BigInt((m[2] ?? "").padEnd(4, "0")); };
/** Paise for a quantity (thousandths) at a price (rupees x 10^4). */
export const valueAt = (q: bigint, price: bigint) => divRound(q * price, 100_000n);
/** Minor units of `currency` for a quantity (thousandths) at a price (units x 10^4). */
export const minorAt = (q: bigint, price: bigint, currency: string) => divRound(q * price * 10n ** BigInt(CURRENCY_EXPONENT[currency] ?? 2), 10_000_000n);

export interface LineQty { ordered: bigint; cancelled: bigint; received: bigint; accepted: bigint; rejected: bigint; returned: bigint; returnedBilled: bigint; billed: bigint; held: bigint }
/** Every quantity of an order line, from the stream. */
export function lineQty(st: PurchasingState, poId: string, lineNo: number): LineQty {
  const o = st.orders.get(poId), l = o?.lines.find((x) => x.lineNo === lineNo);
  const q: LineQty = { ordered: l ? BigInt(l.qty) : 0n, cancelled: 0n, received: 0n, accepted: 0n, rejected: 0n, returned: 0n, returnedBilled: 0n, billed: 0n, held: 0n };
  for (const c of st.cancels) if (c.poId === poId && c.lineNo === lineNo) q.cancelled += BigInt(c.qty);
  for (const r of st.receipts) if (r.poId === poId) for (const x of r.lines) if (x.lineNo === lineNo) { q.received += BigInt(x.received); q.accepted += BigInt(x.accepted); q.rejected += BigInt(x.rejected); }
  for (const i of st.invoices.values()) if (i.poId === poId) for (const x of i.lines) if (x.lineNo === lineNo) {
    if (x.status === "held" && !i.released?.lineNos.includes(lineNo)) q.held += BigInt(x.qty); else q.billed += BigInt(x.qty);
  }
  for (const r of st.returns.values()) if (r.poId === poId && r.lineNo === lineNo) { q.returned += BigInt(r.qty); q.returnedBilled += BigInt(r.fromBilled); }
  return q;
}
/** Accepted, not returned, not billed and not held: what an invoice may still bill, and what GRNI holds. */
export const unbilled = (q: LineQty) => q.accepted - (q.returned - q.returnedBilled) - q.billed - q.held;
export const notReceived = (q: LineQty) => q.ordered - q.cancelled - q.received;

const tagOf = (l: { dimensions?: Record<string, string> }) => l.dimensions?.[PO_DIM] ? `${l.dimensions[PO_DIM]}|${l.dimensions[LINE_DIM] ?? ""}` : null;
/** Ledger balance of an account for an order line (credit negative). */
export function ledgerOf(gl: BookState, accountId: string, poId: string, lineNo: number) {
  let v = 0n;
  const k = `${poId}|${lineNo}`;
  for (const j of gl.journals.values()) for (const l of j.lines) if (l.accountId === accountId && tagOf(l) === k) v += BigInt(l.amount);
  return v;
}

/** A purchase requisition: an approved spending request in planning (FIN-PRC-01). */
export interface Requisition { requestId: string; status: string; accountId: string; amount: string; description: string }
export interface PurchasingDeps { store: EventStore; gl: GeneralLedger; guard: ModuleGuard; clock: () => string;
  /** Stock items of the book, with the inventory account each is received into. */
  items?: (tenant: string, book: string) => Promise<Map<string, string>>;
  requisition?: (tenant: string, book: string, requestId: string) => Promise<Requisition | null>;
  /** The rates table's approved spot rate (book currency per unit), for a foreign-currency order's date. */
  fxRate?: (tenant: string, from: string, to: string, date: string) => Promise<{ rate: string } | null> }

/** Value of the order lines converted from each requisition: ordered, and cancelled (what the cancellation released). */
export function requisitionUse(st: PurchasingState, exceptPo?: string) {
  const out = new Map<string, { ordered: bigint; cancelled: bigint }>();
  for (const o of st.orders.values()) {
    if (o.poId === exceptPo || o.status === "rejected") continue;
    for (const l of o.lines) {
      if (!l.requisition) continue;
      const q = lineQty(st, o.poId, l.lineNo), x = out.get(l.requisition) ?? { ordered: 0n, cancelled: 0n };
      // A foreign-currency order counts against its (book-currency) requisition at the order date's rate.
      const v = (n: bigint) => (o.rate ? toBookMinor(minorAt(n, p4(l.price), o.currency), o.currency, o.rate) : valueAt(n, p4(l.price)));
      x.ordered += v(q.ordered); x.cancelled += v(q.cancelled);
      out.set(l.requisition, x);
    }
  }
  return out;
}

export class PurchasingService {
  constructor(private d: PurchasingDeps) {}
  state(tenant: string, book: string, tx?: TransactionSql) { return purchasingState(this.d.store, tenant, book, tx); }
  private async run(tenant: string, book: string, principal: string, action: string, decide: (s: PurchasingState) => Promise<{ type: string; data: unknown }[]> | { type: string; data: unknown }[], tx?: TransactionSql) {
    const go = async (t: TransactionSql) => {
      await this.d.guard.permit(tenant, principal, action, { book }, t);
      const stream = purchasingStream(tenant, book);
      await t`SELECT pg_advisory_xact_lock(hashtextextended(${stream}, 0))`;
      const s = await this.state(tenant, book, t);
      const events = await decide(s);
      if (!events.length) return s;
      const written = await this.d.store.append("purchasing", tenant, { streamId: stream, expected: s.version, events: events as never }, { principal }, t);
      return written.reduce(evolve, s);
    };
    return tx ? go(tx) : this.d.store.tenantTx(tenant, go);
  }

  /** An order (new, or amended while a draft or rejected: an approved order is not changed). */
  async setOrder(tenant: string, book: string, principal: string, o: Omit<Order, "poId" | "status" | "preparedBy" | "decidedBy" | "decisionNote"> & { poId?: string }) {
    const gl = await this.d.gl.state(tenant, book);
    if (!gl.exists) throw new PurchasingError("no_book", `book ${book} does not exist`, 404);
    const poId = o.poId ?? stableId("po", `${tenant}/${book}/${o.number}`);
    const items = this.d.items ? await this.d.items(tenant, book) : new Map<string, string>();
    const seen = new Set<number>(), reqs = new Map<string, Requisition>();
    // Quantities come in as decimals of the unit (up to 3 places) and are kept in thousandths.
    const lines = o.lines.map((l) => { try { return { ...l, qty: milli(l.qty).toString() }; } catch { throw new PurchasingError("bad_order", `line ${l.lineNo}: ${l.qty} is not a quantity`, 400); } });
    for (const l of lines) {
      if (seen.has(l.lineNo)) throw new PurchasingError("bad_order", `line ${l.lineNo} appears twice`, 400);
      seen.add(l.lineNo);
      if (BigInt(l.qty) <= 0n || p4(l.price) < 0n) throw new PurchasingError("bad_order", `line ${l.lineNo}: a positive quantity and a price`, 400);
      if (l.itemId) { if (!items.has(l.itemId)) throw new PurchasingError("bad_order", `line ${l.lineNo}: ${l.itemId} is not a stock item of this book`, 400); if (!l.location) throw new PurchasingError("bad_order", `line ${l.lineNo}: a stock line names the location it is received at`, 400); }
      else if (!l.account || !gl.accounts.has(l.account)) throw new PurchasingError("bad_order", `line ${l.lineNo}: a non-stock line names the account it is charged to`, 400);
      if (l.requisition) {
        const r = this.d.requisition ? await this.d.requisition(tenant, book, l.requisition) : null;
        if (!r || r.status !== "approved") throw new PurchasingError("bad_requisition", `line ${l.lineNo}: requisition ${l.requisition} is not an approved spending request${r ? ` (it is ${r.status})` : ""}`, 400);
        const charged = l.itemId ? items.get(l.itemId) : l.account;
        if (charged !== r.accountId) throw new PurchasingError("bad_requisition", `line ${l.lineNo}: the requisition is for ${r.accountId}; the line is charged to ${charged}`, 400);
        reqs.set(l.requisition, r);
      }
      if (l.varianceAccount && !gl.accounts.has(l.varianceAccount)) throw new PurchasingError("bad_order", `line ${l.lineNo}: no account ${l.varianceAccount}`, 400);
    }
    // A foreign-currency order (FIN-FX-02): prices in its currency; its date's rate from the rates table is kept on it.
    const functional = gl.config?.functionalCurrency?.code ?? "INR";
    let rate: string | null = null;
    if (o.currency !== functional) {
      if (CURRENCY_EXPONENT[o.currency] === undefined) throw new PurchasingError("bad_order", `${o.currency} is not a supported currency`, 400);
      const r = this.d.fxRate ? await this.d.fxRate(tenant, o.currency, functional, o.date) : null;
      if (!r) throw new PurchasingError("fx_rate_missing", `no approved spot rate for ${o.currency}/${functional} on ${o.date} in the rates table: add it, or have it approved, and save the order again`, 409);
      rate = r.rate;
    }
    const s = await this.run(tenant, book, principal, "purchasing.manage", (st) => {
      const old = st.orders.get(poId);
      if (old?.status === "approved") throw new PurchasingError("approved", `${old.number} is approved; it is not changed (cancel lines or raise a new order)`);
      // A requisition converts into orders up to its approved amount, across every order (checked under the lock).
      const used = requisitionUse(st, poId), mine = new Map<string, bigint>();
      for (const l of lines) if (l.requisition) mine.set(l.requisition, (mine.get(l.requisition) ?? 0n)
        + (rate ? toBookMinor(minorAt(BigInt(l.qty), p4(l.price), o.currency), o.currency, rate) : valueAt(BigInt(l.qty), p4(l.price))));
      for (const [id, v] of mine) {
        const r = reqs.get(id)!, before = used.get(id)?.ordered ?? 0n;
        if (before + v > BigInt(r.amount)) throw new PurchasingError("over_requisition", `requisition ${id} approved ${r.amount} paise; orders would take ${before + v} (raise or revise the requisition)`);
      }
      return [{ type: "PurchaseOrderSet", data: { ...o, lines, rate, poId, bookId: book } }];
    });
    return s.orders.get(poId)!;
  }
  async decideOrder(tenant: string, book: string, principal: string, poId: string, approved: boolean, note: string) {
    const s = await this.run(tenant, book, principal, "purchasing.approve", (st) => {
      const o = st.orders.get(poId);
      if (!o) throw new PurchasingError("no_order", `no order ${poId}`, 404);
      if (o.status !== "draft") throw new PurchasingError("decided", `${o.number} is ${o.status}`);
      if (o.preparedBy === principal) throw new PurchasingError("maker_checker", "maker-checker: the person who raised an order does not approve it", 403);
      return [{ type: "PurchaseOrderDecided", data: { poId, bookId: book, approved, note } }];
    });
    return s.orders.get(poId)!;
  }
  /** Cancel unreceived quantity of a line; what is received is returned instead, never cancelled. */
  async cancelLine(tenant: string, book: string, principal: string, c: { poId: string; lineNo: number; qty: string; reason: string }) {
    const s = await this.run(tenant, book, principal, "purchasing.manage", (st) => {
      const o = st.orders.get(c.poId);
      if (!o?.lines.some((l) => l.lineNo === c.lineNo)) throw new PurchasingError("no_line", `no line ${c.lineNo} on ${c.poId}`, 404);
      const q = lineQty(st, c.poId, c.lineNo), want = milli(c.qty), open = notReceived(q);
      if (want <= 0n || want > open) throw new PurchasingError("over_cancel", `${qtyText(open)} is not yet received and can be cancelled; received goods are returned, not cancelled`);
      return [{ type: "PurchaseLineCancelled", data: { poId: c.poId, bookId: book, lineNo: c.lineNo, qty: want.toString(), reason: c.reason } }];
    });
    return this.orderView(s, await this.d.gl.state(tenant, book), c.poId);
  }
  /** The supplier's credit note for a return billed already: it must equal the debit note. */
  async recordCreditNote(tenant: string, book: string, principal: string, c: { returnId: string; number: string; date: string; amount: string }) {
    const s = await this.run(tenant, book, principal, "purchasing.manage", (st) => {
      const r = st.returns.get(c.returnId);
      if (!r) throw new PurchasingError("no_return", `no return ${c.returnId}`, 404);
      if (!r.debitNote) throw new PurchasingError("not_billed", "nothing of this return was billed: no credit note is due");
      if (r.creditNote) throw new PurchasingError("recorded", `credit note ${r.creditNote.number} is already recorded`);
      if (c.amount !== r.debitNote.amount) throw new PurchasingError("amount_differs", `the credit note is for ${c.amount} paise; the debit note is ${r.debitNote.amount}`);
      return [{ type: "SupplierCreditNoteRecorded", data: { ...c, bookId: book } }];
    });
    return s.returns.get(c.returnId)!;
  }

  /** Ops extension: receipts, invoices, releases and returns, in the same commit as their journal. */
  async record(tx: TransactionSql, ctx: { tenant: string; book: string; principal: string; planId: string }, kind: string, p: Record<string, unknown>) {
    const types: Record<string, string> = { received: "GoodsReceived", invoiced: "SupplierInvoiceMatched", released: "HeldInvoiceReleased", returned: "GoodsReturned" };
    if (!types[kind]) throw new PurchasingError("bad_ext", `unknown purchasing action ${kind}`);
    await this.run(ctx.tenant, ctx.book, ctx.principal, "read", (st) => {
      // Re-checked inside the commit: two plans can never receive, bill or return the same quantity twice.
      if (kind === "received") {
        if (st.receipts.some((r) => r.receiptId === p.receiptId)) return [];
      } else if (kind === "invoiced") {
        if (st.invoices.has(String(p.invoiceId))) return [];
        for (const l of p.lines as { lineNo: number; qty: string }[]) if (BigInt(l.qty) > unbilled(lineQty(st, String(p.poId), l.lineNo)))
          throw new PurchasingError("already_billed", `line ${l.lineNo}: the receipt is already billed or held on another invoice`);
      } else if (kind === "released") {
        if (st.invoices.get(String(p.invoiceId))?.released) return [];
      } else if (kind === "returned") {
        if (st.returns.has(String(p.returnId))) return [];
        const q = lineQty(st, String(p.poId), Number(p.lineNo));
        if (BigInt(String(p.qty)) > q.accepted - q.returned) throw new PurchasingError("over_return", `line ${p.lineNo}: more than was accepted and not returned`);
      }
      return [{ type: types[kind]!, data: { ...p, bookId: ctx.book, planId: ctx.planId } }];
    }, tx);
    return `Purchasing: ${kind} recorded`;
  }

  /** One order with its lines' quantities, GRNI from the ledger against what the quantities say, receipts, invoices and returns. */
  orderView(st: PurchasingState, gl: BookState, poId: string) {
    const o = st.orders.get(poId);
    if (!o) throw new PurchasingError("no_order", `no order ${poId}`, 404);
    const lines = o.lines.map((l) => {
      const q = lineQty(st, poId, l.lineNo), price = p4(l.price);
      // A foreign-currency line's GRNI is at its receipts' rates: it is explained when it is nil exactly when nothing is open.
      const grniLedger = -ledgerOf(gl, GRNI, poId, l.lineNo), open = unbilled(q) + q.held;
      const grniExpected = o.rate ? (open === 0n ? 0n : grniLedger > 0n ? grniLedger : -1n) : valueAt(open, price);
      return { ...l, ordered: qtyText(q.ordered), cancelled: qtyText(q.cancelled), received: qtyText(q.received), accepted: qtyText(q.accepted), rejected: qtyText(q.rejected),
        returned: qtyText(q.returned), billed: qtyText(q.billed - q.returnedBilled), held: qtyText(q.held), notReceived: qtyText(notReceived(q)), unbilled: qtyText(unbilled(q)),
        grni: grniLedger.toString(), grniExplained: grniLedger === grniExpected };
    });
    return { ...o, lines, receipts: st.receipts.filter((r) => r.poId === poId), invoices: [...st.invoices.values()].filter((i) => i.poId === poId),
      returns: [...st.returns.values()].filter((r) => r.poId === poId), grni: lines.reduce((t, l) => t + BigInt(l.grni), 0n).toString(), grniExplained: lines.every((l) => l.grniExplained) };
  }
  async view(tenant: string, book: string, principal: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    const [gl, st] = await Promise.all([this.d.gl.state(tenant, book), this.state(tenant, book)]);
    const orders = [...st.orders.values()].map((o) => this.orderView(st, gl, o.poId)).reverse();
    return { orders, held: orders.flatMap((o) => o.invoices.filter((i) => (i.freightHeld || i.lines.some((l) => l.status === "held")) && !i.released).map((i) => ({ poId: o.poId, number: o.number, invoiceId: i.invoiceId, invoice: i.number,
      lines: i.lines.filter((l) => l.status === "held"), freight: i.freightHeld ? i.freight : "0" }))),
      creditNotesDue: orders.flatMap((o) => o.returns.filter((r) => r.debitNote && !r.creditNote).map((r) => ({ poId: o.poId, number: o.number, returnId: r.returnId, amount: r.debitNote!.amount, date: r.date }))),
      grni: orders.reduce((t, o) => t + BigInt(o.grni), 0n).toString() };
  }
}
