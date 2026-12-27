/**
 * Purchasing operations (FIN-PRC-02/04/05), registered with the ops service by the cell. Each is approved by a person
 * other than its preparer and records itself in the purchasing stream in the same commit as its journal; every journal
 * line carries po=<order> and poline=<line>.
 *
 *   receive_goods            a receipt against an approved order: received, accepted and rejected per line; accepted
 *                            goods at the order price, Dr inventories (a stock movement) or the line's account, Cr GRNI.
 *                            More than is open on the line beyond the order's over-receipt tolerance needs a reason.
 *   match_supplier_invoice   three-way match per line: quantity against accepted and not yet billed or held, price
 *                            against the order within tolerance (per unit or per extended line), tax against the rate,
 *                            currency against the order, freight against what was agreed. Matched (and approved) lines:
 *                            Dr GRNI at the order price, Dr the variance account with the difference, Dr GST input,
 *                            Cr the supplier with the document number and due date. The rest is held, unposted.
 *   release_held_invoice     posts the held portion of an invoice, once, with a reason
 *   return_goods             goods back to the supplier against the line's receipts, oldest first, never more than was
 *                            accepted and is still in stock: the unbilled part clears GRNI, the billed part is a debit
 *                            note against the invoice (Dr the supplier, Cr inventories, the price difference and the tax)
 */
import { z } from "zod";
import { Id, IsoDate, divRound, formatForeign, parseAmount, stableId, toBookMinor, type Line } from "@kuber/contracts";
import { BILL_DIM, DOC_DIM, DUE_DIM, fxPositions, validateJournal, type BookState } from "@kuber/gl";
import { FX_ACCOUNTS, FX_REALISED, OpsError, type Action, type Check, type Draft, type ExtensionHandler, type OpContext, type OpDef } from "@kuber/ops";
import { ITEM_DIM, MOVE_DIM, STOCK_ACCOUNTS, STOCK_EXT, type StockService, type StockState } from "@kuber/stock";
import type { EventData } from "@kuber/contracts";
import {
  FREIGHT, GRNI, GST_INPUT, LINE_DIM, PO_DIM, PPV, PURCHASING_ACCOUNTS, PurchasingError, ledgerOf, lineQty, milli, minorAt, notReceived, p4, qtyText, unbilled, valueAt,
  type Order, type OrderLine, type PurchasingService, type PurchasingState,
} from "./service.ts";

export const PURCHASING_EXT = "purchasing";
export const CREDITORS = "CREDITORS";
const rs = (v: bigint) => { const n = v < 0n ? -v : v; return `${v < 0n ? "-" : ""}₹${(n / 100n).toLocaleString("en-IN")}.${String(n % 100n).padStart(2, "0")}`; };
const Rupees = z.union([z.string(), z.number()]).transform((v, c) => {
  try { const p: bigint = parseAmount(String(v)); if (p < 0n) throw new Error(); return p; } catch { c.addIssue({ code: "custom", message: `not an amount: ${v}` }); return z.NEVER; }
});
const Qty = z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(/^\d{1,12}(\.\d{1,3})?$/, "a quantity with up to 3 decimals"));
const Price = z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(/^\d{1,12}(\.\d{1,4})?$/, "a unit price in rupees with up to 4 decimals"));
const jid = (ctx: OpContext, seed: string) => stableId("ops-journal", `${ctx.tenant}/${ctx.book}/${ctx.state.seq}/${seed}`);
const mid = (ctx: OpContext, seed: string) => stableId("stockmove", `${ctx.tenant}/${ctx.book}/${ctx.state.seq}/${seed}`);
const postJ = (journalId: string, txnDate: string, narration: string, lines: Line[]): Action =>
  ({ type: "gl", command: { kind: "PostJournal", journalId, txnDate, narration, voucherType: "journal", lines, autonomy: "human", entry: "manual" } });
const KNOWN = { ...STOCK_ACCOUNTS, ...PURCHASING_ACCOUNTS, ...FX_ACCOUNTS };
function withAccounts(s: BookState, ids: string[]) {
  const add = [...new Set(ids)].filter((id) => !s.accounts.has(id) && KNOWN[id]);
  if (!add.length) return { state: s, actions: [] as Action[] };
  const accounts = new Map(s.accounts);
  for (const id of add) accounts.set(id, KNOWN[id]!);
  return { state: { ...s, accounts }, actions: add.map((id) => ({ type: "gl", command: { kind: "AddAccount", account: KNOWN[id]! } }) as Action) };
}
function validates(s: BookState, date: string, lines: Line[], checks: Check[]) {
  try { validateJournal(s, date, lines, "owner:approver"); checks.push({ label: "Ledger rules satisfied", ok: true, blocking: true }); }
  catch (e) { checks.push({ label: "Ledger rules satisfied", ok: false, blocking: true, detail: e instanceof Error ? e.message : String(e) }); }
}
const blocked = (c: Check[]) => c.some((x) => x.blocking && !x.ok);
const links: [string, string][] = [["Purchasing", "/purchasing"]];
const tag = (poId: string, lineNo: number, more: Record<string, string> = {}) => ({ [PO_DIM]: poId, [LINE_DIM]: String(lineNo), ...more });
const L = (accountId: string, amount: bigint, dimensions: Record<string, string>, partyId?: string): Line => ({ accountId, amount: amount.toString(), ...(partyId ? { partyId } : {}), dimensions });
const abs = (v: bigint) => (v < 0n ? -v : v);
/** FIN-PRC-01: what a line converted from a requisition charges carries commitment=<request>, so planning consumes it. */
const commit = (l: OrderLine): Record<string, string> => (l.requisition ? { [COMMITMENT_DIM]: l.requisition } : {});
const COMMITMENT_DIM = "commitment";
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

async function orderOf(svc: PurchasingService, ctx: OpContext, poId: string) {
  const st = await svc.state(ctx.tenant, ctx.book), o = st.orders.get(poId);
  if (!o) throw new OpsError("no_order", `no purchase order ${poId}`, 404);
  return { st, o };
}
const lineOf = (o: Order, lineNo: number) => {
  const l = o.lines.find((x) => x.lineNo === lineNo);
  if (!l) throw new OpsError("no_line", `${o.number} has no line ${lineNo}`, 404);
  return l;
};
/** A foreign-currency order: its currency differs from the book's. Its amounts are shown in that currency. */
const foreign = (ctx: OpContext, o: Order) => o.currency !== ctx.state.config.functionalCurrency.code;
const money = (v: bigint, currency: string, functional: string) => (currency === functional ? rs(v) : formatForeign(v, currency));
/** The rates table's spot rate on the date (FIN-FX-02); a missing one is a blocking check, naming the rate to add. */
async function spotRate(ctx: OpContext, currency: string, date: string, checks: Check[]) {
  const functional = ctx.state.config.functionalCurrency.code;
  const r = ctx.svc.fxRate ? await ctx.svc.fxRate(ctx.tenant, currency, functional, "spot", date) : null;
  checks.push({ label: `A ${currency}/${functional} rate for ${date} in the rates table`, ok: !!r, blocking: true, detail: r ? `${r.rate} (${r.rateSource}, ${r.rateDate})` : "add the rate, or have it approved, and prepare again" });
  return r?.rate ?? null;
}
/** GRNI carried for a foreign-currency line, taken in proportion to the quantity it still covers (receipts at their own rates). */
const grniShare = (gl: BookState, st: PurchasingState, o: Order, lineNo: number, qty: bigint) => {
  const q = lineQty(st, o.poId, lineNo), covers = unbilled(q) + q.held, g = -ledgerOf(gl, GRNI, o.poId, lineNo);
  return covers > 0n ? divRound(g * qty, covers) : 0n;
};
type MoveData = EventData<"StockMoved">;
const moved = (m: MoveData): Action => ({ type: "ext", module: STOCK_EXT, kind: "moved", payload: m as unknown as Record<string, unknown> });
const ext = (kind: string, payload: Record<string, unknown>): Action => ({ type: "ext", module: PURCHASING_EXT, kind, payload });

/** One invoice line priced and checked against its order line. */
/** One invoice line priced and checked against its order line, in the order's currency (minor units). */
function priceCheck(o: Order, l: OrderLine, qty: bigint, price: string, tax: bigint, functional: string) {
  const po = p4(l.price), inv = p4(price), reasons: string[] = [], cur = o.currency, m = (v: bigint) => money(v, cur, functional);
  const absUnit = (BigInt(o.tolerance.priceAbs) * 10_000n) / 10n ** BigInt(cur === "JPY" || cur === "KRW" || cur === "VND" ? 0 : 2);
  if (o.tolerance.basis === "unit") {
    const limit = [divRound(po * BigInt(o.tolerance.priceBp), 10_000n), absUnit].reduce((a, b) => (a > b ? a : b));
    if (abs(inv - po) > limit) reasons.push(`price ${price} against ${l.price} on the order: more than the tolerance of ${o.tolerance.priceBp / 100}% or ${m(BigInt(o.tolerance.priceAbs))} a unit`);
  } else {
    const at = minorAt(qty, po, cur), limit = [divRound(at * BigInt(o.tolerance.priceBp), 10_000n), BigInt(o.tolerance.priceAbs)].reduce((a, b) => (a > b ? a : b));
    if (abs(minorAt(qty, inv, cur) - at) > limit) reasons.push(`line value ${m(minorAt(qty, inv, cur))} against ${m(at)} at the order price: more than the tolerance of ${o.tolerance.priceBp / 100}% or ${m(BigInt(o.tolerance.priceAbs))} on the line`);
  }
  const expected = divRound(minorAt(qty, inv, cur) * BigInt(l.taxRateBp), 10_000n);
  if (abs(tax - expected) > 100n) reasons.push(`tax ${m(tax)} against ${m(expected)} at ${l.taxRateBp / 100}%`);
  const cleared = minorAt(qty, po, cur), variance = minorAt(qty, inv, cur) - cleared;
  return { reasons, cleared, variance, value: cleared + variance };
}

/** The journal lines that bill invoice lines (and freight) to the supplier. */
/**
 * The journal lines that bill invoice lines (and freight) to the supplier, in the book's currency. A foreign-currency
 * invoice credits the supplier with its own amount at the invoice's rate (Line.fx); what that differs from GRNI cleared at
 * the receipts' rates, the price difference and tax at the invoice rate is a realised exchange difference.
 */
type BillLine = { lineNo: number; tax: string; cleared: string; variance: string; fx?: { value: string; tax: string } };
function billLines(o: Order, lines: BillLine[], freight: bigint, doc: string, due: string, fx?: { currency: string; rate: string; freight: bigint }) {
  const out: Line[] = [];
  let total = freight;
  for (const x of lines) {
    const l = o.lines.find((y) => y.lineNo === x.lineNo)!, cleared = BigInt(x.cleared), variance = BigInt(x.variance), tax = BigInt(x.tax);
    if (cleared) out.push(L(GRNI, cleared, tag(o.poId, l.lineNo)));
    if (variance) out.push(L(l.varianceAccount ?? PPV, variance, tag(o.poId, l.lineNo)));
    if (tax) out.push(L(GST_INPUT, tax, tag(o.poId, l.lineNo)));
    total += cleared + variance + tax;
  }
  if (freight) out.push(L(o.freightAccount ?? FREIGHT, freight, { [PO_DIM]: o.poId }));
  if (fx) {
    const owed = lines.reduce((t, x) => t + BigInt(x.fx!.value) + BigInt(x.fx!.tax), fx.freight);
    if (!owed) return { lines: out, total: 0n };
    const credit = toBookMinor(owed, fx.currency, fx.rate), diff = credit - total;
    if (diff) out.push(L(FX_REALISED, diff, { [PO_DIM]: o.poId }));
    out.push({ ...L(CREDITORS, -credit, { [PO_DIM]: o.poId, [DOC_DIM]: doc, [DUE_DIM]: due }, o.partyId), fx: { currency: fx.currency, amount: (-owed).toString(), rate: fx.rate, kind: "transaction" } });
    return { lines: out, total: credit };
  }
  if (total) out.push(L(CREDITORS, -total, { [PO_DIM]: o.poId, [DOC_DIM]: doc, [DUE_DIM]: due }, o.partyId));
  return { lines: out, total };
}
const freightBilled = (st: PurchasingState, poId: string) => [...st.invoices.values()].filter((i) => i.poId === poId)
  .reduce((t, i) => t + (!i.freightHeld || i.released?.freight ? BigInt(i.freight) : 0n), 0n);

export function purchasingOperations(svc: PurchasingService, stock: StockService): OpDef<any>[] {
  const RecInput = z.object({ poId: Id, date: IsoDate.optional(), receiver: z.string().trim().min(2).max(200), evidence: z.string().trim().min(2).max(500).describe("the delivery challan, gate entry or inspection report"),
    lines: z.array(z.object({ lineNo: z.number().int().min(1), received: Qty, accepted: Qty, rejected: Qty.default("0"), batch: Id.optional() })).min(1).max(500),
    overReceiptReason: z.string().trim().min(3).max(500).optional().describe("why more than the order allows is accepted; the checker approves it") });
  const receive: OpDef<z.infer<typeof RecInput>> = {
    name: "receive_goods", title: "Receive goods against a purchase order", kind: "write", gate: "policy",
    personChecker: "a goods receipt is approved by a person other than its preparer",
    description: "Record a goods receipt against an approved purchase order: per line the quantity received, accepted and rejected. Accepted goods are valued at the order price: Dr inventories (a stock movement at the line's location) or the line's account, Cr goods received not invoiced. Rejected goods are recorded, never valued. More than is open on a line beyond the order's over-receipt tolerance needs a reason. Approved by a person other than the preparer.",
    input: RecInput,
    async plan(ctx, i): Promise<Draft> {
      const { st, o } = await orderOf(svc, ctx, i.poId), checks: Check[] = [], date = i.date ?? ctx.today;
      const sst = await stock.state(ctx.tenant, ctx.book);
      checks.push({ label: "The order is approved", ok: o.status === "approved", blocking: true, detail: o.status === "approved" ? undefined : `${o.number} is ${o.status}` });
      // A foreign-currency receipt is valued at the order price, converted at the receipt date's rate (Ind AS 21 / IAS 21 / AS 11).
      const rate = foreign(ctx, o) ? await spotRate(ctx, o.currency, date, checks) : null;
      const seen = new Set<number>(), lines: Line[] = [], moves: MoveData[] = [], rows: string[][] = [], recLines: Record<string, unknown>[] = [], over: string[] = [], beyond: string[] = [];
      const journalSeed = `receipt/${o.poId}/${st.receipts.length}/${i.lines.map((l) => `${l.lineNo}:${l.received}`).join(",")}`;
      const journalId = jid(ctx, journalSeed);
      let total = 0n;
      for (const r of i.lines) {
        const l = lineOf(o, r.lineNo), q = lineQty(st, o.poId, l.lineNo), rec = milli(r.received), acc = milli(r.accepted), rej = milli(r.rejected);
        if (seen.has(r.lineNo)) checks.push({ label: `Line ${r.lineNo} once`, ok: false, blocking: true });
        seen.add(r.lineNo);
        checks.push({ label: `Line ${l.lineNo}: accepted and rejected make up what was received`, ok: rec > 0n && acc + rej === rec, blocking: true, detail: `received ${r.received}, accepted ${r.accepted}, rejected ${r.rejected}` });
        const open = notReceived(q), allowance = divRound((q.ordered - q.cancelled) * BigInt(o.tolerance.overReceiptBp), 10_000n);
        if (rec > open) (rec > open + allowance ? beyond : over).push(`line ${l.lineNo}: ${qtyText(rec)} received, ${qtyText(open)} open`);
        const fxValue = rate ? minorAt(acc, p4(l.price), o.currency) : null, value = rate ? toBookMinor(fxValue!, o.currency, rate) : foreign(ctx, o) ? 0n : valueAt(acc, p4(l.price));
        let moveId: string | null = null;
        if (acc > 0n) {
          if (l.itemId) {
            const item = sst.items.get(l.itemId);
            if (!item) { checks.push({ label: `Line ${l.lineNo}: ${l.itemId} is a stock item`, ok: false, blocking: true }); continue; }
            if (item.batchTracked) checks.push({ label: `Line ${l.lineNo}: the batch is named`, ok: !!r.batch, blocking: true });
            checks.push({ label: `Line ${l.lineNo}: location ${l.location} is active`, ok: !!sst.locations.get(l.location!)?.active, blocking: true });
            moveId = mid(ctx, `${journalSeed}/${l.lineNo}`);
            moves.push({ moveId, bookId: ctx.book, itemId: item.itemId, kind: "receipt", qty: acc.toString(), location: l.location!, toLocation: null, batch: r.batch ?? null, owned: true,
              value: value.toString(), ofMove: null, date, reference: `${o.number} line ${l.lineNo}`, journalId: value ? journalId : null, unit: item.baseUnit, enteredQty: qtyText(acc), planId: null, counterAccount: GRNI });
            if (value) lines.push(L(item.inventoryAccount, value, tag(o.poId, l.lineNo, { [ITEM_DIM]: item.itemId, [MOVE_DIM]: moveId, ...commit(l) })));
          } else if (value) lines.push(L(l.account!, value, tag(o.poId, l.lineNo, commit(l))));
          if (value) lines.push(L(GRNI, -value, tag(o.poId, l.lineNo)));
        }
        total += value;
        rows.push([String(l.lineNo), l.description, qtyText(rec), qtyText(acc), qtyText(rej), rs(value)]);
        recLines.push({ lineNo: l.lineNo, received: rec.toString(), accepted: acc.toString(), rejected: rej.toString(), moveId, value: value.toString(), ...(fxValue !== null ? { fxValue: fxValue.toString() } : {}) });
      }
      if (over.length) checks.push({ label: "Within the order's over-receipt tolerance", ok: false, blocking: false, detail: over.join("; ") });
      if (beyond.length) checks.push({ label: "Over-receipt beyond tolerance is explained", ok: !!i.overReceiptReason, blocking: true, detail: `${beyond.join("; ")}${i.overReceiptReason ? `: ${i.overReceiptReason}` : ": give overReceiptReason for the checker to approve"}` });
      const { state, actions } = withAccounts(ctx.state, [GRNI, ...lines.map((x) => x.accountId)]);
      if (lines.length) validates(state, date, lines, checks);
      return { title: `Goods receipt against ${o.number}`, summary: `${rs(total)} accepted into ${moves.length ? "inventories" : "the lines' accounts"}${over.length + beyond.length ? "; over-receipt flagged" : ""}`, checks, amountPaise: total,
        sections: [{ title: "Lines", kind: "table", columns: ["Line", "Description", "Received", "Accepted", "Rejected", "Value"], rows }],
        actions: blocked(checks) ? [] : [...actions, ...(lines.length ? [postJ(journalId, date, `Goods received: ${o.number} (${i.evidence})`, lines)] : []), ...moves.map(moved),
          ext("received", { receiptId: journalId, poId: o.poId, date, receiver: i.receiver, evidence: i.evidence, journalId: lines.length ? journalId : null, lines: recLines,
            overReceipt: over.length + beyond.length ? i.overReceiptReason ?? "within the order's tolerance" : null, rate })],
        data: { receiptId: journalId, journalId: lines.length ? journalId : null, value: total.toString() }, links };
    },
  };

  const MatchInput = z.object({ poId: Id, number: z.string().trim().min(1).max(60).describe("the supplier's invoice number"), date: IsoDate.optional(), due: IsoDate.optional(),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(), freight: Rupees.default(0n),
    lines: z.array(z.object({ lineNo: z.number().int().min(1), qty: Qty, price: Price, tax: Rupees.default(0n) })).min(1).max(500),
    approve: z.array(z.object({ lineNo: z.number().int().min(1), reason: z.string().trim().min(3).max(500) })).max(500).default([]).describe("lines outside tolerance the checker approves now, with the reason"),
    approveFreight: z.string().trim().min(3).max(500).optional().describe("why freight above the order is approved") });
  const match: OpDef<z.infer<typeof MatchInput>> = {
    name: "match_supplier_invoice", title: "Match a supplier invoice to its order and receipts", kind: "write", gate: "policy",
    personChecker: "a supplier invoice is matched and approved by a person other than its preparer",
    description: "Three-way match a supplier invoice per line: quantity against what was accepted and is not yet billed or held (a receipt is never billed twice), price against the order within its tolerance (per unit or per extended line), tax against the line's rate, currency against the order, freight against what was agreed. Matched lines, and lines approved with a reason, are posted: Dr GRNI at the order price, Dr the line's variance account with the price difference, Dr GST input, Cr the supplier with the invoice number and due date. Lines outside tolerance are held apart, unposted, until released. Approved by a person other than the preparer.",
    input: MatchInput,
    async plan(ctx, i): Promise<Draft> {
      const { st, o } = await orderOf(svc, ctx, i.poId), checks: Check[] = [], date = i.date ?? ctx.today, due = i.due ?? addDays(date, o.creditDays);
      const functional = ctx.state.config.functionalCurrency.code, m = (v: bigint) => money(v, o.currency, functional);
      checks.push({ label: "The order is approved", ok: o.status === "approved", blocking: true });
      const rate = foreign(ctx, o) ? await spotRate(ctx, o.currency, date, checks) : null, conv = (v: bigint) => (rate ? toBookMinor(v, o.currency, rate) : v);
      checks.push({ label: "In the order's currency", ok: (i.currency ?? o.currency) === o.currency, blocking: true, detail: `invoice ${i.currency ?? o.currency}, order ${o.currency}` });
      const seen = new Set<number>(), out: (BillLine & { qty: string; price: string; status: "matched" | "held" | "approved"; reasons: string[] })[] = [], rows: string[][] = [];
      for (const x of i.lines) {
        const l = lineOf(o, x.lineNo), q = lineQty(st, o.poId, l.lineNo), qty = milli(x.qty), open = unbilled(q);
        if (seen.has(x.lineNo)) checks.push({ label: `Line ${x.lineNo} once`, ok: false, blocking: true });
        seen.add(x.lineNo);
        checks.push({ label: `Line ${l.lineNo}: no more than was accepted and is not yet billed`, ok: qty > 0n && qty <= open, blocking: true,
          detail: `${x.qty} billed; ${qtyText(open)} accepted and not yet billed or held${q.held ? ` (${qtyText(q.held)} held on another invoice)` : ""}` });
        const c = priceCheck(o, l, qty, x.price, x.tax, functional), ok = i.approve.find((a) => a.lineNo === l.lineNo);
        const status = c.reasons.length === 0 ? "matched" : ok ? "approved" : "held";
        if (c.reasons.length) checks.push({ label: `Line ${l.lineNo} ${status === "approved" ? "approved outside tolerance" : "held: outside tolerance"}`, ok: false, blocking: false, detail: `${c.reasons.join("; ")}${ok ? `. Approved: ${ok.reason}` : ""}` });
        // Foreign currency: GRNI is cleared at what the receipts carried, the price difference and tax at the invoice's rate.
        const cleared = rate ? grniShare(ctx.state, st, o, l.lineNo, qty) : c.cleared;
        out.push({ lineNo: l.lineNo, qty: qty.toString(), price: x.price, tax: conv(x.tax).toString(), status, cleared: cleared.toString(), variance: conv(c.variance).toString(), reasons: c.reasons,
          ...(rate ? { fx: { value: c.value.toString(), tax: x.tax.toString() } } : {}) });
        rows.push([String(l.lineNo), l.description, x.qty, `${x.price} (order ${l.price})`, m(x.tax), m(c.variance), status]);
      }
      const agreed = BigInt(o.freight) - freightBilled(st, o.poId), freightOver = i.freight > (agreed < 0n ? 0n : agreed), freightHeld = freightOver && !i.approveFreight;
      if (freightOver) checks.push({ label: freightHeld ? "Freight held: more than agreed" : "Freight above the order approved", ok: false, blocking: false, detail: `${m(i.freight)} invoiced, ${m(agreed)} agreed and not yet billed${i.approveFreight ? `. Approved: ${i.approveFreight}` : ""}` });
      const posted = out.filter((x) => x.status !== "held"), held = out.filter((x) => x.status === "held");
      const journalId = jid(ctx, `invoice/${o.poId}/${i.number}`);
      const freight = freightHeld ? 0n : i.freight;
      const { lines, total } = billLines(o, posted, conv(freight), i.number, due, rate ? { currency: o.currency, rate, freight } : undefined);
      const { state, actions } = withAccounts(ctx.state, [GRNI, PPV, GST_INPUT, FREIGHT, ...lines.map((x) => x.accountId)]);
      if (lines.length && !blocked(checks)) validates(state, date, lines, checks);
      const heldValue = held.reduce((t, x) => t + BigInt(x.cleared) + BigInt(x.variance) + BigInt(x.tax), 0n) + (freightHeld ? conv(i.freight) : 0n);
      const invoiceId = stableId("supplier-invoice", `${ctx.tenant}/${ctx.book}/${o.poId}/${i.number}`);
      checks.push({ label: "Not already matched", ok: !st.invoices.has(invoiceId), blocking: true, detail: `${o.number} already has invoice ${i.number}` });
      return { title: `Supplier invoice ${i.number} against ${o.number}`, summary: `${rs(total)} to the supplier${heldValue ? `; ${rs(heldValue)} held` : ""}`, checks, amountPaise: total,
        sections: [{ title: "Three-way match", kind: "table", columns: ["Line", "Description", "Quantity", "Price", "Tax", "Price difference", "Status"], rows }],
        actions: blocked(checks) ? [] : [...actions, ...(lines.length ? [postJ(journalId, date, `Supplier invoice ${i.number}: ${o.number}`, lines)] : []),
          ext("invoiced", { invoiceId, poId: o.poId, number: i.number, date, due, journalId: lines.length ? journalId : null, lines: out, freight: i.freight.toString(), freightHeld,
            ...(rate ? { currency: o.currency, rate } : {}),
            approval: [...i.approve.filter((a) => out.some((x) => x.lineNo === a.lineNo && x.status === "approved")).map((a) => `line ${a.lineNo}: ${a.reason}`), ...(freightOver && i.approveFreight ? [`freight: ${i.approveFreight}`] : [])].join("; ").slice(0, 500) || null })],
        data: { invoiceId, journalId: lines.length ? journalId : null, posted: total.toString(), held: heldValue.toString(), heldLines: held.map((x) => x.lineNo), freightHeld }, links };
    },
  };

  const RelInput = z.object({ invoiceId: Id, reason: z.string().trim().min(3).max(500).describe("why the held portion is now accepted (e.g. the buyer agreed the new price)"), date: IsoDate.optional() });
  const release: OpDef<z.infer<typeof RelInput>> = {
    name: "release_held_invoice", title: "Release the held part of a supplier invoice", kind: "write", gate: "policy",
    personChecker: "a held invoice is released by a person other than its preparer",
    description: "Post the held lines (and held freight) of a matched supplier invoice, once, with the reason they are now accepted: Dr GRNI at the order price, Dr the variance account with the difference, Dr GST input, Cr the supplier. Approved by a person other than the preparer.",
    input: RelInput,
    async plan(ctx, i): Promise<Draft> {
      const st = await svc.state(ctx.tenant, ctx.book), inv = st.invoices.get(i.invoiceId);
      if (!inv) throw new OpsError("no_invoice", `no supplier invoice ${i.invoiceId}`, 404);
      const o = st.orders.get(inv.poId)!, checks: Check[] = [], date = i.date ?? ctx.today, held = inv.lines.filter((x) => x.status === "held");
      checks.push({ label: "Something is held", ok: !inv.released && (held.length > 0 || inv.freightHeld), blocking: true, detail: inv.released ? "already released" : undefined });
      const journalId = jid(ctx, `release/${inv.invoiceId}`);
      const fr = inv.freightHeld ? BigInt(inv.freight) : 0n;
      const { lines, total } = billLines(o, held, inv.rate ? toBookMinor(fr, o.currency, inv.rate) : fr, `${inv.number} held part`, inv.due,
        inv.rate ? { currency: o.currency, rate: inv.rate, freight: fr } : undefined);
      const { state, actions } = withAccounts(ctx.state, [GRNI, PPV, GST_INPUT, FREIGHT, ...lines.map((x) => x.accountId)]);
      if (lines.length) validates(state, date, lines, checks);
      return { title: `Release held part of invoice ${inv.number} (${o.number})`, summary: `${rs(total)} to the supplier. ${i.reason}`, checks, amountPaise: total,
        actions: blocked(checks) ? [] : [...actions, postJ(journalId, date, `Supplier invoice ${inv.number}, held part released: ${i.reason}`, lines),
          ext("released", { invoiceId: inv.invoiceId, journalId, lineNos: held.map((x) => x.lineNo), freight: inv.freightHeld, reason: i.reason })],
        data: { journalId, amount: total.toString() }, links };
    },
  };

  const RetInput = z.object({ poId: Id, lineNo: z.number().int().min(1), qty: Qty, date: IsoDate.optional(), reason: z.string().trim().min(3).max(500) });
  const ret: OpDef<z.infer<typeof RetInput>> = {
    name: "return_goods", title: "Return goods to the supplier", kind: "write", gate: "policy",
    personChecker: "a purchase return is approved by a person other than its preparer",
    description: "Return goods of an order line to the supplier, against its receipts oldest first and never more than was accepted and is still in stock (consumed stock is never reversed). What is not yet billed clears GRNI; what is billed becomes a debit note against the invoice: Dr the supplier, Cr inventories at cost, the price difference and the GST input. The supplier's credit note is then recorded against the return. Approved by a person other than the preparer.",
    input: RetInput,
    async plan(ctx, i): Promise<Draft> {
      const { st, o } = await orderOf(svc, ctx, i.poId), l = lineOf(o, i.lineNo), checks: Check[] = [], date = i.date ?? ctx.today, qty = milli(i.qty);
      const q = lineQty(st, o.poId, l.lineNo), open = unbilled(q), billedOpen = q.billed - q.returnedBilled;
      checks.push({ label: "No more than was accepted and is not yet returned", ok: qty > 0n && qty <= q.accepted - q.returned, blocking: true, detail: `${qtyText(q.accepted - q.returned)} can be returned` });
      checks.push({ label: "Not from a portion held on an invoice", ok: qty <= open + billedOpen, blocking: true, detail: q.held ? `${qtyText(q.held)} is held on an invoice: release it first` : undefined });
      const fromUnbilled = qty < open ? qty : open > 0n ? open : 0n, fromBilled = qty - fromUnbilled;
      // Receipts oldest first, less what earlier returns took from each.
      const taken = new Map<string, bigint>();
      for (const r of st.returns.values()) for (const x of r.receipts) taken.set(x.receiptId, (taken.get(x.receiptId) ?? 0n) + BigInt(x.qty));
      const parts: { receiptId: string; moveId: string | null; qty: bigint }[] = [];
      let left = qty;
      for (const r of st.receipts.filter((x) => x.poId === o.poId)) {
        const rl = r.lines.find((x) => x.lineNo === l.lineNo);
        if (!rl || left <= 0n) continue;
        const avail = BigInt(rl.accepted) - (taken.get(r.receiptId) ?? 0n);
        if (avail <= 0n) continue;
        const t = avail < left ? avail : left;
        parts.push({ receiptId: r.receiptId, moveId: rl.moveId, qty: t });
        taken.set(r.receiptId, (taken.get(r.receiptId) ?? 0n) + t);
        left -= t;
      }
      const returnId = jid(ctx, `return/${o.poId}/${l.lineNo}/${q.returned}/${qty}`);
      const moves: MoveData[] = [];
      let cost = 0n;
      if (l.itemId && !blocked(checks)) {
        let sst: StockState = await stock.state(ctx.tenant, ctx.book);
        const item = sst.items.get(l.itemId)!;
        for (const p of parts) {
          const m: MoveData = { moveId: mid(ctx, `${returnId}/${p.receiptId}`), bookId: ctx.book, itemId: item.itemId, kind: "return_out", qty: p.qty.toString(), location: l.location!, toLocation: null,
            batch: sst.moves.find((x) => x.moveId === p.moveId)?.batch ?? null, owned: true, value: null, ofMove: p.moveId, date, reference: `${o.number} line ${l.lineNo}: ${i.reason}`.slice(0, 500),
            journalId: null, unit: item.baseUnit, enteredQty: qtyText(p.qty), planId: null, counterAccount: GRNI };
          const pv = stock.preview(sst, item, m);
          if (pv.negative) { checks.push({ label: "The goods are still in stock", ok: false, blocking: true, detail: `short by ${qtyText(pv.negative.short)} ${item.baseUnit} at ${pv.negative.location}: consumed stock is not returned` }); break; }
          cost += pv.cost;
          moves.push(m);
          sst = { ...sst, moves: [...sst.moves, { ...m, by: "" }] };
        }
        if (!blocked(checks)) checks.push({ label: "The goods are still in stock", ok: true, blocking: true });
      } else cost = foreign(ctx, o) ? grniShare(ctx.state, st, o, l.lineNo, qty) : valueAt(qty, p4(l.price));
      // Unbilled first at the order price; the billed part at the invoice price with its share of the tax.
      const fxo = foreign(ctx, o), po = p4(l.price), lines: Line[] = [];
      const grni = fxo ? grniShare(ctx.state, st, o, l.lineNo, fromUnbilled) : valueAt(fromUnbilled, po);
      const credit = l.itemId ? { dims: (m?: string) => tag(o.poId, l.lineNo, { [ITEM_DIM]: l.itemId!, ...(m ? { [MOVE_DIM]: m } : {}), ...commit(l) }) } : null;
      let debitNote: { invoiceId: string; journalId: string; amount: string } | null = null, billAmt = 0n, taxShare = 0n, billCost = 0n, carried: bigint | null = null, priceDiff = 0n;
      if (fromBilled > 0n) {
        // The latest posted invoice for the line takes the debit note.
        const inv = [...st.invoices.values()].filter((x) => x.poId === o.poId && x.lines.some((y) => y.lineNo === l.lineNo && (y.status !== "held" || x.released?.lineNos.includes(l.lineNo)))).at(-1);
        const il = inv?.lines.find((y) => y.lineNo === l.lineNo);
        const bill = il ? (il.status === "held" ? inv!.released!.journalId : inv!.journalId) : null;
        checks.push({ label: "The invoice the goods were billed on", ok: !!bill, blocking: true });
        if (inv && il && bill && inv.rate && il.fx) {
          // A foreign-currency bill: the debit note takes its foreign amount out of the supplier's position at the
          // position's carrying value; the difference to the invoice rate is a realised exchange difference.
          const fxAmt = minorAt(fromBilled, p4(il.price), o.currency), fxTax = divRound(BigInt(il.fx.tax) * fromBilled, BigInt(il.qty)), f = fxAmt + fxTax;
          const pos = fxPositions(ctx.state).find((x) => x.accountId === CREDITORS && x.partyId === o.partyId && x.currency === o.currency);
          carried = !pos || pos.fx === 0n ? toBookMinor(f, o.currency, inv.rate) : pos.fx + f === 0n ? -pos.paise : divRound(pos.paise * f, pos.fx);
          billAmt = toBookMinor(fxAmt, o.currency, inv.rate);
          priceDiff = toBookMinor(fxAmt - minorAt(fromBilled, po, o.currency), o.currency, inv.rate);   // the price difference reversed, at the invoice rate
          taxShare = divRound(BigInt(il.tax) * fromBilled, BigInt(il.qty));
          debitNote = { invoiceId: inv.invoiceId, journalId: bill, amount: f.toString() };
          lines.push({ ...L(CREDITORS, carried, { [PO_DIM]: o.poId, [BILL_DIM]: bill }, o.partyId), fx: { currency: o.currency, amount: f.toString(), kind: "settlement" } });
          if (taxShare) lines.push(L(GST_INPUT, -taxShare, tag(o.poId, l.lineNo)));
        } else if (inv && il && bill) {
          billAmt = valueAt(fromBilled, p4(il.price));
          taxShare = divRound(BigInt(il.tax) * fromBilled, BigInt(il.qty));
          debitNote = { invoiceId: inv.invoiceId, journalId: bill, amount: (billAmt + taxShare).toString() };
          lines.push(L(CREDITORS, billAmt + taxShare, { [PO_DIM]: o.poId, [BILL_DIM]: bill }, o.partyId));
          if (taxShare) lines.push(L(GST_INPUT, -taxShare, tag(o.poId, l.lineNo)));
        }
      }
      if (grni) lines.push(L(GRNI, grni, tag(o.poId, l.lineNo)));
      // Inventory (or the line's account) comes out at its cost; the receipt's cost split pro rata between the two parts.
      billCost = qty ? divRound(cost * fromBilled, qty) : 0n;
      const unbilledCost = cost - billCost;
      if (credit) {
        // One inventory line per stock movement, so each carries its movement.
        const item = (await stock.state(ctx.tenant, ctx.book)).items.get(l.itemId!)!;
        let remaining = cost;
        moves.forEach((m, k) => {
          const c = k === moves.length - 1 ? remaining : divRound(cost * BigInt(m.qty), qty);
          remaining -= c;
          if (c) lines.push(L(item.inventoryAccount, -c, credit.dims(m.moveId)));
        });
      } else if (cost) lines.push(L(l.account!, -cost, tag(o.poId, l.lineNo, commit(l))));
      // Price difference to the variance account; for a foreign-currency bill, the rest (receipt rate against the
      // supplier position's carrying rate) is a realised exchange difference.
      const diff = (grni - unbilledCost) + (carried === null ? billAmt - billCost : priceDiff);
      if (diff) lines.push(L(l.varianceAccount ?? PPV, -diff, tag(o.poId, l.lineNo)));
      const fxDiff = carried === null ? 0n : carried - taxShare - billCost - priceDiff;
      if (fxDiff) lines.push(L(FX_REALISED, -fxDiff, { [PO_DIM]: o.poId }));
      const journalId = lines.length ? returnId : null;
      const { state, actions } = withAccounts(ctx.state, [GRNI, PPV, GST_INPUT, ...lines.map((x) => x.accountId)]);
      if (lines.length && !blocked(checks)) validates(state, date, lines, checks);
      const fm = (v: bigint) => money(v, o.currency, ctx.state.config.functionalCurrency.code);
      return { title: `Return ${i.qty} of ${l.description} (${o.number} line ${l.lineNo})`, summary: `${qtyText(fromUnbilled)} not yet billed clears ${rs(grni)} of GRNI${debitNote ? `; ${qtyText(fromBilled)} billed: debit note of ${fm(BigInt(debitNote.amount))}` : ""}. ${i.reason}`,
        checks, amountPaise: grni + billAmt + taxShare,
        sections: [{ title: "Receipts returned against", kind: "table", columns: ["Receipt", "Quantity"], rows: parts.map((p) => [p.receiptId, qtyText(p.qty)]) }],
        actions: blocked(checks) ? [] : [...actions, ...(journalId ? [postJ(journalId, date, `Goods returned: ${o.number} line ${l.lineNo}: ${i.reason}`.slice(0, 500), lines)] : []),
          ...moves.map((m) => moved({ ...m, journalId })),
          ext("returned", { returnId, poId: o.poId, lineNo: l.lineNo, date, qty: qty.toString(), fromUnbilled: fromUnbilled.toString(), fromBilled: fromBilled.toString(),
            receipts: parts.map((p) => ({ receiptId: p.receiptId, moveId: p.moveId, qty: p.qty.toString() })), journalId, debitNote, reason: i.reason })],
        data: { returnId, journalId, debitNote }, links };
    },
  };
  return [receive, match, release, ret];
}

export const purchasingExtension = (svc: PurchasingService): ExtensionHandler => async (tx, ctx, a) => {
  try { return await svc.record(tx, ctx, a.kind, a.payload as Record<string, unknown>); }
  catch (e) { if (e instanceof PurchasingError) throw new OpsError(e.code, `${e.message} (nothing was applied)`, e.status); throw e; }
};
