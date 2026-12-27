/**
 * Sales operations (FIN-REV-03), registered with the ops service by the cell, each approved by a person other than its
 * preparer:
 *
 *   issue_sales_invoice    a GST tax invoice: the customer, place of supply and lines; output tax split CGST/SGST or IGST;
 *                          stock lines leave stock at cost in the same journal; numbered consecutively in the year
 *   issue_credit_note      against an invoice: goods returned (back into stock at the cost they left at) or a price
 *                          reduction, tax reversed at the invoice's rates, never beyond what was invoiced
 *   cancel_sales_invoice   a whole invoice with nothing received or credited against it; the number stays, with the reason
 */
import { z } from "zod";
import { Id, IsoDate, divRound, parseAmount, stableId, type Account, type EventData, type Line } from "@kuber/contracts";
import { BILL_DIM, DOC_DIM, DUE_DIM, validateJournal, type BookState } from "@kuber/gl";
import { OpsError, type Action, type Check, type Draft, type ExtensionHandler, type OpContext, type OpDef } from "@kuber/ops";
import { ITEM_DIM, MOVE_DIM, STOCK_ACCOUNTS, STOCK_EXT, fromMilli, toMilli, type StockService, type StockState } from "@kuber/stock";
import { OUTSIDE_INDIA, STATE_CODES, creditNoteDeadline, docNumber, fyOf, gstinValid, hsnValid, rateBp, supplyOf, taxOn, type SupplyType } from "./gst.ts";
import { CGST_OUT, CN_DIM, IGST_OUT, INV_DIM, SGST_OUT, SalesError, credited, nextSeq, openOn, type Invoice, type SalesService, type SalesState } from "./service.ts";
import { CONTRACT_ASSET, CONTRACT_DIM, CONTRACT_LIABILITY, OBLIGATION_DIM, earnings, position } from "./contracts.ts";

export const SALES_EXT = "sales";
export const SALES_RETURNS = "SALESRET", ROUND_OFF = "ROUNDOFF", SALES_REVENUE = "SALES";
const acct = (accountId: string, name: string, nature: Account["nature"], taxonomyTag: string, o: Partial<Account> = {}): Account =>
  ({ accountId, name, nature, taxonomyTag, isGroupAccount: false, isContra: false, isControl: false, isCashLike: false, requiredDims: [], ...o });
/** Accounts the sales operations add the first time a plan needs them. */
export const SALES_ACCOUNTS: Record<string, Account> = {
  [SALES_REVENUE]: acct(SALES_REVENUE, "Revenue from sale of goods", "income", "PL.revenue"),
  SALESSVC: acct("SALESSVC", "Revenue from services", "income", "PL.revenue"),
  [SALES_RETURNS]: acct(SALES_RETURNS, "Sales returns and allowances", "income", "PL.revenue", { isContra: true }),
  [CGST_OUT]: acct(CGST_OUT, "Output CGST", "liability", "BS.statutory_dues"),
  [SGST_OUT]: acct(SGST_OUT, "Output SGST / UTGST", "liability", "BS.statutory_dues"),
  [IGST_OUT]: acct(IGST_OUT, "Output IGST", "liability", "BS.statutory_dues"),
  [ROUND_OFF]: acct(ROUND_OFF, "Rounding off", "expense", "PL.other_expenses"),
  // FIN-REV-02: billed in advance of performance (Ind AS 115 contract liability) and earned before it is billed (contract asset).
  [CONTRACT_LIABILITY]: acct(CONTRACT_LIABILITY, "Contract liabilities (revenue received or billed in advance)", "liability", "BS.other_current_liabilities"),
  [CONTRACT_ASSET]: acct(CONTRACT_ASSET, "Contract assets (revenue earned, not yet billed)", "asset", "BS.other_current_assets"),
  ...STOCK_ACCOUNTS,
};
const rs = (v: bigint | string) => { const p = BigInt(v), n = p < 0n ? -p : p; return `${p < 0n ? "-" : ""}₹${(n / 100n).toLocaleString("en-IN")}.${String(n % 100n).padStart(2, "0")}`; };
const Rupees = z.union([z.string(), z.number()]).transform((v, c) => {
  try { const p = BigInt(parseAmount(String(v))); if (p < 0n) throw new Error(); return p; } catch { c.addIssue({ code: "custom", message: `not an amount: ${v}` }); return z.NEVER; }
});
const Qty = z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(/^\d{1,12}(\.\d{1,3})?$/, "a quantity with up to 3 decimals"));
const Price = z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(/^\d{1,12}(\.\d{1,4})?$/, "a unit price with up to 4 decimals"));
const Rate = z.union([z.string(), z.number()]).transform(String).describe("GST rate in percent: 0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 12, 18, 28 or 40");
const jid = (ctx: OpContext, seed: string) => stableId("ops-journal", `${ctx.tenant}/${ctx.book}/${ctx.state.seq}/${seed}`);
const mid = (ctx: OpContext, seed: string) => stableId("stockmove", `${ctx.tenant}/${ctx.book}/${ctx.state.seq}/${seed}`);
const postJ = (journalId: string, txnDate: string, narration: string, lines: Line[], voucherType: string): Action =>
  ({ type: "gl", command: { kind: "PostJournal", journalId, txnDate, narration, voucherType, lines, autonomy: "human", entry: "manual" } });
const L = (accountId: string, amount: bigint, dimensions: Record<string, string>, partyId?: string): Line => ({ accountId, amount: amount.toString(), ...(partyId ? { partyId } : {}), dimensions });
function withAccounts(s: BookState, ids: string[]) {
  const add = [...new Set(ids)].filter((id) => !s.accounts.has(id) && SALES_ACCOUNTS[id]);
  if (!add.length) return { state: s, actions: [] as Action[] };
  const accounts = new Map(s.accounts);
  for (const id of add) accounts.set(id, SALES_ACCOUNTS[id]!);
  return { state: { ...s, accounts }, actions: add.map((id) => ({ type: "gl", command: { kind: "AddAccount", account: SALES_ACCOUNTS[id]! } }) as Action) };
}
function validates(s: BookState, date: string, lines: Line[], checks: Check[]) {
  try { validateJournal(s, date, lines, "owner:approver"); checks.push({ label: "Ledger rules satisfied", ok: true, blocking: true }); }
  catch (e) { checks.push({ label: "Ledger rules satisfied", ok: false, blocking: true, detail: e instanceof Error ? e.message : String(e) }); }
}
const blocked = (c: Check[]) => c.some((x) => x.blocking && !x.ok);
const links: [string, string][] = [["Sales", "/sales"]];
type MoveData = EventData<"StockMoved">;
const moved = (m: MoveData): Action => ({ type: "ext", module: STOCK_EXT, kind: "moved", payload: m as unknown as Record<string, unknown> });
const ext = (kind: string, payload: Record<string, unknown>): Action => ({ type: "ext", module: SALES_EXT, kind, payload });
const p4 = (p: string) => { const m = /^(\d{1,12})(?:\.(\d{1,4}))?$/.exec(p)!; return BigInt(m[1]!) * 10_000n + BigInt((m[2] ?? "").padEnd(4, "0")); };
/** Paise for a quantity (thousandths) at a price (rupees x 10^4). */
const valueAt = (q: bigint, price: bigint) => divRound(q * price, 100_000n);
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** Rupee rounding of a document total (r.46 allows the total in rupees; the difference goes to rounding off). */
const toRupee = (paise: bigint) => divRound(paise, 100n) * 100n;
/** A stock state with planned movements appended, so two lines of one item are costed one after the other. */
const withMoves = (st: StockState, ms: MoveData[]): StockState => ({ ...st, moves: [...st.moves, ...ms.map((m) => ({ ...m, by: "" }))] });

async function load(svc: SalesService, ctx: OpContext) {
  const st = await svc.state(ctx.tenant, ctx.book);
  if (!st.settings) throw new OpsError("no_settings", "save the sales settings first (GSTIN, state, number series and accounts)", 409);
  return { st, cfg: st.settings };
}
function invoiceOf(st: SalesState, id: string) {
  const i = st.invoices.get(id) ?? [...st.invoices.values()].find((x) => x.number === id);
  if (!i) throw new OpsError("no_invoice", `no invoice ${id}`, 404);
  return i;
}

export function salesOperations(svc: SalesService, stock: StockService): OpDef<any>[] {
  const InvInput = z.object({ partyId: Id, date: IsoDate.optional(), dueDate: IsoDate.optional(),
    placeOfSupply: z.string().regex(/^\d{2}$/).optional().describe("state code where the goods are delivered (default: the customer's GSTIN state, or the seller's for an unregistered customer)"),
    supplyType: z.enum(["domestic", "export_lut", "export_igst", "sez_lut", "sez_igst"]).default("domestic"),
    lines: z.array(z.object({ itemId: Id.optional().describe("a stock item: it leaves stock at cost"), description: z.string().trim().min(1).max(300), hsn: z.string().trim().describe("HSN for goods or SAC for services"),
      qty: Qty, unit: z.string().trim().max(40).optional(), price: Price, discount: Rupees.default(0n), gstRate: Rate, location: Id.optional(), revenueAccount: Id.optional() })).min(1).max(500),
    reference: z.string().trim().max(200).optional().describe("the customer's order number"),
    contractId: Id.optional().describe("FIN-REV-02: bill under this revenue contract: the taxable value goes to the contract liability and is earned by recognise_contract_revenue, not on issue") });
  const invoice: OpDef<z.infer<typeof InvInput>> = {
    name: "issue_sales_invoice", title: "Issue a sales invoice", kind: "write", gate: "policy",
    personChecker: "a sales invoice is approved by a person other than its preparer",
    description: "Issue a GST tax invoice (CGST Rules r.46): the customer, place of supply and lines with HSN or SAC, quantity, price, discount and GST rate. Within the seller's state CGST and SGST at half the rate each, otherwise IGST; exports and SEZ supplies under a letter of undertaking are zero rated. Dr the customer, Cr revenue and output tax; stock lines leave stock at FIFO or weighted-average cost (Dr cost of goods sold, Cr inventories). Numbered consecutively in the financial year. Approved by a person other than the preparer.",
    input: InvInput,
    async plan(ctx, i): Promise<Draft> {
      const { st, cfg } = await load(svc, ctx), checks: Check[] = [], date = i.date ?? ctx.today;
      const party = await svc.d.party(ctx.tenant, i.partyId, date);
      if (!party) throw new OpsError("no_party", `no party ${i.partyId}`, 404);
      checks.push({ label: "The party is a customer", ok: party.kind === "customer" || party.kind === "both", blocking: true, detail: party.kind });
      const gstin = party.gstin;
      if (gstin) checks.push({ label: "The customer's GSTIN is valid", ok: gstinValid(gstin), blocking: true, detail: gstin });
      const type = i.supplyType as SupplyType, exported = type.startsWith("export");
      if (type.startsWith("sez")) checks.push({ label: "A supply to an SEZ names the unit's GSTIN", ok: !!gstin, blocking: true });
      const pos = exported ? OUTSIDE_INDIA : i.placeOfSupply ?? gstin?.slice(0, 2) ?? cfg.stateCode;
      checks.push({ label: "The place of supply is a state or union territory", ok: !!STATE_CODES[pos] && (exported || pos !== OUTSIDE_INDIA), blocking: true, detail: `${pos} ${STATE_CODES[pos] ?? ""}` });
      if (!i.placeOfSupply && !gstin && !exported) checks.push({ label: "Place of supply for an unregistered customer", ok: false, blocking: false, detail: `taken as the seller's state ${STATE_CODES[cfg.stateCode]}; give placeOfSupply if the goods are delivered elsewhere` });
      if (gstin && i.placeOfSupply && i.placeOfSupply !== gstin.slice(0, 2) && type === "domestic") checks.push({ label: "Delivered outside the customer's registered state", ok: false, blocking: false, detail: `${STATE_CODES[i.placeOfSupply]} (bill to ${STATE_CODES[gstin.slice(0, 2)]})` });
      const { inter, zeroRated } = supplyOf(cfg.stateCode, type, pos);
      const contract = i.contractId ? st.contracts.get(i.contractId) : undefined;
      if (i.contractId) {
        checks.push({ label: `Contract ${i.contractId} exists and is with this customer`, ok: !!contract && contract.partyId === i.partyId, blocking: true, detail: contract ? contract.title : "no such contract" });
        if (i.lines.some((l) => l.itemId)) checks.push({ label: "Stock goes out through a delivery, not on a contract invoice", ok: false, blocking: true, detail: "bill goods under a contract as non-stock lines and record the delivery as performance evidence" });
      }
      const sst = await stock.state(ctx.tenant, ctx.book);
      const seq = nextSeq(st, "invoice", date), number = docNumber(cfg.invoicePrefix, date, seq);
      const invoiceId = stableId("salesinv", `${ctx.tenant}/${ctx.book}/${number}`), journalId = jid(ctx, `sales/${number}`);
      const lines: Line[] = [], moves: MoveData[] = [], rec: EventData<"SalesInvoiceIssued">["lines"] = [], rows: string[][] = [];
      let taxable = 0n, cgst = 0n, sgst = 0n, igst = 0n, cost = 0n;
      i.lines.forEach((l, k) => {
        const lineNo = k + 1, bp = rateBp(l.gstRate), qty = toMilli(l.qty), price = p4(l.price);
        checks.push({ label: `Line ${lineNo}: ${l.hsn} is an HSN or SAC code of at least ${cfg.hsnDigits} digits`, ok: hsnValid(l.hsn, cfg.hsnDigits), blocking: true });
        checks.push({ label: `Line ${lineNo}: ${l.gstRate}% is a notified GST rate`, ok: bp !== null, blocking: true });
        if (!cfg.gstin) checks.push({ label: `Line ${lineNo}: no GST is charged by an unregistered seller`, ok: (bp ?? 0) === 0, blocking: true });
        checks.push({ label: `Line ${lineNo}: a positive quantity`, ok: qty > 0n, blocking: true });
        const gross = valueAt(qty, price), t = gross - l.discount;
        checks.push({ label: `Line ${lineNo}: the discount is within the line value`, ok: t >= 0n, blocking: true, detail: `${rs(gross)} less ${rs(l.discount)}` });
        const x = taxOn(t, cfg.gstin ? bp ?? 0 : 0, inter, zeroRated);
        let moveId: string | null = null, lineCost: bigint | null = null, unit = l.unit ?? "nos";
        const revenue = l.revenueAccount ?? (l.itemId ? cfg.revenueAccount : l.hsn.startsWith("99") ? "SALESSVC" : cfg.revenueAccount);
        const d: Record<string, string> = { [INV_DIM]: invoiceId, ...(contract ? { [CONTRACT_DIM]: contract.contractId } : {}) };
        if (l.itemId) {
          const item = sst.items.get(l.itemId);
          if (!item) { checks.push({ label: `Line ${lineNo}: ${l.itemId} is a stock item`, ok: false, blocking: true }); }
          else {
            unit = item.baseUnit;
            const loc = l.location ?? [...sst.locations.values()].find((x) => x.active)?.locationId ?? "";
            checks.push({ label: `Line ${lineNo}: location ${loc || "(none)"} is active`, ok: !!sst.locations.get(loc)?.active, blocking: true });
            if (item.batchTracked) checks.push({ label: `Line ${lineNo}: ${item.name} is batch tracked: issue its batch from the stock page and bill it as a non-stock line`, ok: false, blocking: true });
            moveId = mid(ctx, `sale/${number}/${lineNo}`);
            const m: MoveData = { moveId, bookId: ctx.book, itemId: item.itemId, kind: "issue", qty: qty.toString(), location: loc, toLocation: null, batch: null, owned: true, value: null, ofMove: null,
              date, reference: `${number} line ${lineNo}`, journalId, unit: item.baseUnit, enteredQty: l.qty, planId: null, counterAccount: item.cogsAccount };
            const p = stock.preview(withMoves(sst, moves), item, m);
            checks.push({ label: `Line ${lineNo}: enough ${item.name} at ${loc}, then and later`, ok: !p.negative, blocking: true, detail: p.negative ? `short by ${fromMilli(p.negative.short)} ${item.baseUnit} on ${p.negative.date}` : undefined });
            lineCost = p.cost; cost += p.cost;
            moves.push(m);
            d[ITEM_DIM] = item.itemId;
            if (p.cost > 0n) lines.push(L(item.cogsAccount, p.cost, { ...d, [MOVE_DIM]: moveId }), L(item.inventoryAccount, -p.cost, { ...d, [MOVE_DIM]: moveId }));
          }
        }
        // FIN-REV-02: under a contract the invoice earns nothing; its taxable value is a contract liability until performance.
        if (t) lines.push(L(contract ? CONTRACT_LIABILITY : revenue, -t, d));
        if (x.cgst) lines.push(L(CGST_OUT, -x.cgst, d));
        if (x.sgst) lines.push(L(SGST_OUT, -x.sgst, d));
        if (x.igst) lines.push(L(IGST_OUT, -x.igst, d));
        taxable += t; cgst += x.cgst; sgst += x.sgst; igst += x.igst;
        rec.push({ lineNo, itemId: l.itemId ?? null, description: l.description, hsn: l.hsn, qty: qty.toString(), unit, price: l.price, discount: l.discount.toString(), rateBp: bp ?? 0,
          revenueAccount: contract ? CONTRACT_LIABILITY : revenue, location: moveId ? moves.at(-1)!.location : null, moveId, cost: lineCost?.toString() ?? null, taxable: t.toString(), cgst: x.cgst.toString(), sgst: x.sgst.toString(), igst: x.igst.toString() });
        rows.push([String(lineNo), l.description, l.hsn, fromMilli(qty), t.toString(), `${(bp ?? 0) / 100}%`, (x.cgst + x.sgst + x.igst).toString()]);
      });
      const exact = taxable + cgst + sgst + igst, total = cfg.roundOff ? toRupee(exact) : exact, round = total - exact;
      if (round) lines.push(L(ROUND_OFF, -round, { [INV_DIM]: invoiceId }));
      const due = i.dueDate ?? addDays(date, party.creditDays ?? 0);
      checks.push({ label: "The invoice has a value", ok: total > 0n, blocking: true });
      lines.unshift(L(cfg.receivableAccount, total, { [INV_DIM]: invoiceId, [DOC_DIM]: number, [DUE_DIM]: due }, i.partyId));
      const { state, actions } = withAccounts(ctx.state, lines.map((l) => l.accountId));
      validates(state, date, lines, checks);
      if (cfg.einvoice) checks.push({ label: "E-invoice: register it with the IRP and record its IRN", ok: false, blocking: false, detail: "the invoice shows IRN pending until the IRN is recorded" });
      const payload: EventData<"SalesInvoiceIssued"> = { invoiceId, bookId: ctx.book, number, fiscalYear: fyOf(date).label, seq, date, dueDate: due, partyId: i.partyId, customerName: party.name,
        customerGstin: gstin, placeOfSupply: pos, supplyType: type, interState: inter, lines: rec, taxable: taxable.toString(), cgst: cgst.toString(), sgst: sgst.toString(), igst: igst.toString(),
        roundOff: round.toString(), total: total.toString(), journalId, irnRequired: cfg.einvoice && !!gstin, reference: i.reference ?? null, planId: null, contractId: contract?.contractId ?? null };
      const taxText = inter ? `IGST ${rs(igst)}` : `CGST ${rs(cgst)} + SGST ${rs(sgst)}`;
      return { title: `Sales invoice ${number} to ${party.name}`, summary: `Taxable ${rs(taxable)}, ${zeroRated ? "zero rated" : taxText}${round ? `, rounding ${rs(round)}` : ""}: ${rs(total)}${cost ? `; cost of goods ${rs(cost)}` : ""}. Place of supply ${STATE_CODES[pos]}.`,
        checks, amountPaise: total, actions: blocked(checks) ? [] : [...actions, postJ(journalId, date, `Sales invoice ${number}: ${party.name}`, lines, "sales"), ...moves.map(moved), ext("invoiced", payload as unknown as Record<string, unknown>)],
        sections: [{ title: "Lines", kind: "table", columns: ["Line", "Description", "HSN/SAC", "Quantity", "Taxable", "Rate", "Tax"], money: [4, 6], rows }],
        data: { invoiceId, number, journalId, taxable: taxable.toString(), cgst: cgst.toString(), sgst: sgst.toString(), igst: igst.toString(), roundOff: round.toString(), total: total.toString(), cost: cost.toString(), placeOfSupply: pos, interState: inter }, links };
    },
  };

  const CnInput = z.object({ invoiceId: z.string().trim().min(1).max(80).describe("the invoice id or number"), date: IsoDate.optional(), kind: z.enum(["return", "price", "other"]).default("return"),
    reason: z.string().trim().min(3).max(500), location: Id.optional().describe("where returned goods are put back (default: where they left from)"),
    lines: z.array(z.object({ lineNo: z.number().int().min(1), qty: Qty.optional().describe("quantity returned"), amount: Rupees.optional().describe("taxable value reduced, for a price reduction") })).min(1).max(500) });
  const creditNote: OpDef<z.infer<typeof CnInput>> = {
    name: "issue_credit_note", title: "Issue a credit note against a sales invoice", kind: "write", gate: "policy",
    personChecker: "a credit note is approved by a person other than its preparer",
    description: "Credit a customer against one invoice (CGST Act s.34): goods returned come back into stock at the cost they left at, or the taxable value is reduced; output tax is reversed at the invoice's rates and split. Never more than was invoiced, line by line, and not after 30 November following the financial year of the invoice. Approved by a person other than the preparer.",
    input: CnInput,
    async plan(ctx, i): Promise<Draft> {
      const { st, cfg } = await load(svc, ctx), checks: Check[] = [], date = i.date ?? ctx.today;
      const inv = invoiceOf(st, i.invoiceId);
      checks.push({ label: "The invoice is not cancelled", ok: !inv.cancelled, blocking: true });
      checks.push({ label: "On or after the invoice date", ok: date >= inv.date, blocking: true });
      checks.push({ label: "Within the time allowed for a credit note (CGST Act s.34(2))", ok: date <= creditNoteDeadline(inv.date), blocking: true, detail: `by ${creditNoteDeadline(inv.date)}` });
      const sst = await stock.state(ctx.tenant, ctx.book);
      const seq = nextSeq(st, "credit_note", date), number = docNumber(cfg.creditNotePrefix, date, seq);
      const noteId = stableId("salescn", `${ctx.tenant}/${ctx.book}/${number}`), journalId = jid(ctx, `salescn/${number}`);
      const lines: Line[] = [], moves: MoveData[] = [], rec: EventData<"SalesCreditNoteIssued">["lines"] = [], rows: string[][] = [];
      let taxable = 0n, cgst = 0n, sgst = 0n, igst = 0n, back = 0n;
      const seen = new Set<number>();
      let whole = true;
      for (const r of i.lines) {
        const l = inv.lines.find((x) => x.lineNo === r.lineNo);
        if (!l || seen.has(r.lineNo)) { checks.push({ label: `Line ${r.lineNo} is on ${inv.number}, once`, ok: false, blocking: true }); continue; }
        seen.add(r.lineNo);
        const c = credited(st, inv.invoiceId, l.lineNo), lq = BigInt(l.qty), lt = BigInt(l.taxable);
        const qty = r.qty ? toMilli(r.qty) : 0n;
        checks.push({ label: `Line ${l.lineNo}: a quantity returned or an amount`, ok: qty > 0n || (r.amount ?? 0n) > 0n, blocking: true });
        if (qty && i.kind !== "return") checks.push({ label: `Line ${l.lineNo}: goods come back only on a return`, ok: false, blocking: true });
        checks.push({ label: `Line ${l.lineNo}: not more than was invoiced and not yet credited`, ok: c.qty + qty <= lq, blocking: true, detail: `${fromMilli(lq - c.qty)} can be returned` });
        // A full return of the rest of a line takes exactly what is left (no rounding residue).
        const last = qty > 0n && c.qty + qty === lq;
        const t = r.amount ?? (last ? lt - c.taxable : divRound(lt * qty, lq));
        checks.push({ label: `Line ${l.lineNo}: value within what is left to credit`, ok: c.taxable + t <= lt, blocking: true, detail: `${rs(lt - c.taxable)} left` });
        const left = lt - c.taxable, share = (tax: string, done: bigint) => (left === t ? BigInt(tax) - done : divRound(BigInt(tax) * t, lt));
        const x = { cgst: share(l.cgst, c.cgst), sgst: share(l.sgst, c.sgst), igst: share(l.igst, c.igst) };
        if (c.taxable + t !== lt) whole = false;
        let moveId: string | null = null, value: bigint | null = null;
        const d: Record<string, string> = { [INV_DIM]: inv.invoiceId, [CN_DIM]: noteId, ...(inv.contractId ? { [CONTRACT_DIM]: inv.contractId } : {}) };
        if (qty && l.itemId && l.moveId) {
          const item = sst.items.get(l.itemId)!;
          value = last ? BigInt(l.cost ?? "0") - c.cost : divRound(BigInt(l.cost ?? "0") * qty, lq);
          const loc = i.location ?? l.location!;
          checks.push({ label: `Line ${l.lineNo}: location ${loc} is active`, ok: !!sst.locations.get(loc)?.active, blocking: true });
          moveId = mid(ctx, `salesreturn/${number}/${l.lineNo}`);
          moves.push({ moveId, bookId: ctx.book, itemId: item.itemId, kind: "return_in", qty: qty.toString(), location: loc, toLocation: null, batch: null, owned: true, value: value.toString(), ofMove: l.moveId,
            date, reference: `${number}: ${i.reason}`, journalId, unit: item.baseUnit, enteredQty: r.qty!, planId: null, counterAccount: item.cogsAccount });
          d[ITEM_DIM] = item.itemId;
          if (value) lines.push(L(item.inventoryAccount, value, { ...d, [MOVE_DIM]: moveId }), L(item.cogsAccount, -value, { ...d, [MOVE_DIM]: moveId }));
          back += value;
        } else if (l.itemId) d[ITEM_DIM] = l.itemId;
        // A credit on a contract invoice reduces what was billed under the contract (the next recognition re-nets it).
        if (t) lines.push(L(inv.contractId ? CONTRACT_LIABILITY : SALES_RETURNS, t, d));
        if (x.cgst) lines.push(L(CGST_OUT, x.cgst, d));
        if (x.sgst) lines.push(L(SGST_OUT, x.sgst, d));
        if (x.igst) lines.push(L(IGST_OUT, x.igst, d));
        taxable += t; cgst += x.cgst; sgst += x.sgst; igst += x.igst;
        rec.push({ lineNo: l.lineNo, qty: qty.toString(), moveId, cost: value?.toString() ?? null, taxable: t.toString(), cgst: x.cgst.toString(), sgst: x.sgst.toString(), igst: x.igst.toString() });
        rows.push([String(l.lineNo), l.description, fromMilli(qty), t.toString(), (x.cgst + x.sgst + x.igst).toString()]);
      }
      // Lines not on this note must already be fully credited for the note to close the invoice (and its rounding).
      for (const l of inv.lines) if (!seen.has(l.lineNo) && credited(st, inv.invoiceId, l.lineNo).taxable !== BigInt(l.taxable)) whole = false;
      const priorRound = [...st.notes.values()].filter((n) => n.invoiceId === inv.invoiceId).reduce((a, n) => a + BigInt(n.roundOff), 0n);
      const round = whole ? BigInt(inv.roundOff) - priorRound : 0n;
      if (round) lines.push(L(ROUND_OFF, round, { [INV_DIM]: inv.invoiceId, [CN_DIM]: noteId }));
      const total = taxable + cgst + sgst + igst + round;
      checks.push({ label: "The credit note has a value", ok: total > 0n || back > 0n, blocking: true });
      // Against the invoice while it is open; what it has been paid already becomes credit on the customer's account.
      const open = inv.cancelled ? 0n : openOn(ctx.state, inv, cfg.receivableAccount);
      const against = total <= open ? total : open > 0n ? open : 0n;
      if (against) lines.push(L(cfg.receivableAccount, -against, { [BILL_DIM]: inv.journalId, [DOC_DIM]: number, [CN_DIM]: noteId }, inv.partyId));
      if (total - against) lines.push(L(cfg.receivableAccount, -(total - against), { [DOC_DIM]: number, [CN_DIM]: noteId }, inv.partyId));
      if (total - against) checks.push({ label: "Credit beyond what is open on the invoice", ok: false, blocking: false, detail: `${rs(total - against)} is kept as credit on the customer's account (refund or adjust it)` });
      const { state, actions } = withAccounts(ctx.state, lines.map((l) => l.accountId));
      validates(state, date, lines, checks);
      const irnRequired = cfg.einvoice && !!inv.customerGstin;
      if (irnRequired) checks.push({ label: "E-invoice: register the credit note with the IRP and record its IRN", ok: false, blocking: false });
      const payload: EventData<"SalesCreditNoteIssued"> = { noteId, bookId: ctx.book, number, fiscalYear: fyOf(date).label, seq, invoiceId: inv.invoiceId, date, kind: i.kind, reason: i.reason, lines: rec,
        taxable: taxable.toString(), cgst: cgst.toString(), sgst: sgst.toString(), igst: igst.toString(), roundOff: round.toString(), total: total.toString(), journalId, irnRequired, planId: null };
      return { title: `Credit note ${number} against ${inv.number}`, summary: `${i.kind === "return" ? "Goods returned" : "Value reduced"}: taxable ${rs(taxable)}, tax ${rs(cgst + sgst + igst)}, total ${rs(total)}${back ? `; ${rs(back)} back into stock` : ""}. ${i.reason}`,
        checks, amountPaise: total, actions: blocked(checks) ? [] : [...actions, postJ(journalId, date, `Credit note ${number} against ${inv.number}: ${i.reason}`, lines, "credit_note"), ...moves.map(moved),
          ext("credited", payload as unknown as Record<string, unknown>)],
        sections: [{ title: "Lines", kind: "table", columns: ["Line", "Description", "Returned", "Taxable", "Tax"], money: [3, 4], rows }],
        data: { noteId, number, journalId, taxable: taxable.toString(), cgst: cgst.toString(), sgst: sgst.toString(), igst: igst.toString(), roundOff: round.toString(), total: total.toString(), returnedCost: back.toString() }, links };
    },
  };

  const CancelInput = z.object({ invoiceId: z.string().trim().min(1).max(80).describe("the invoice id or number"), reason: z.string().trim().min(3).max(500), date: IsoDate.optional() });
  const cancel: OpDef<z.infer<typeof CancelInput>> = {
    name: "cancel_sales_invoice", title: "Cancel a sales invoice", kind: "write", gate: "policy",
    personChecker: "a cancelled invoice is approved by a person other than its preparer",
    description: "Cancel a whole invoice that nothing has been received or credited against: every line is reversed (goods back into stock at the cost they left at) and the number is kept, marked cancelled with the reason. An e-invoice whose IRN is older than 24 hours cannot be cancelled on the IRP: issue a credit note instead. Approved by a person other than the preparer.",
    input: CancelInput,
    async plan(ctx, i): Promise<Draft> {
      const { st, cfg } = await load(svc, ctx), checks: Check[] = [], date = i.date ?? ctx.today;
      const inv: Invoice = invoiceOf(st, i.invoiceId);
      checks.push({ label: "Not cancelled already", ok: !inv.cancelled, blocking: true });
      checks.push({ label: "No credit notes against it", ok: ![...st.notes.values()].some((n) => n.invoiceId === inv.invoiceId), blocking: true });
      const open = openOn(ctx.state, inv, cfg.receivableAccount);
      checks.push({ label: "Nothing received against it", ok: open === BigInt(inv.total), blocking: true, detail: `${rs(BigInt(inv.total) - open)} settled` });
      if (inv.irn) checks.push({ label: "The IRN can still be cancelled on the IRP (within 24 hours)", ok: date <= addDays(inv.irn.ackDate, 1), blocking: true, detail: `acknowledged ${inv.irn.ackDate}` });
      const orig = ctx.state.journals.get(inv.journalId);
      if (!orig) throw new OpsError("no_journal", `the journal of ${inv.number} is not in this book`, 404);
      const journalId = jid(ctx, `salescancel/${inv.invoiceId}`), returns: { lineNo: number; moveId: string }[] = [], moves: MoveData[] = [];
      const sst = await stock.state(ctx.tenant, ctx.book);
      const lines: Line[] = [];
      for (const l of orig.lines) {
        const mv = l.dimensions?.[MOVE_DIM];
        if (mv) continue;                                   // stock lines are reversed by a return into stock below
        const dims = { ...(l.dimensions ?? {}) };
        delete dims[DUE_DIM];
        if (l.accountId === cfg.receivableAccount && l.partyId === inv.partyId) { delete dims[DOC_DIM]; dims[BILL_DIM] = inv.journalId; }
        lines.push({ ...l, amount: (-BigInt(l.amount)).toString(), dimensions: dims });
      }
      for (const l of inv.lines) if (l.itemId && l.moveId) {
        const item = sst.items.get(l.itemId)!, moveId = mid(ctx, `salescancel/${inv.invoiceId}/${l.lineNo}`), value = BigInt(l.cost ?? "0");
        moves.push({ moveId, bookId: ctx.book, itemId: item.itemId, kind: "return_in", qty: l.qty, location: l.location!, toLocation: null, batch: null, owned: true, value: value.toString(), ofMove: l.moveId,
          date, reference: `${inv.number} cancelled: ${i.reason}`, journalId, unit: item.baseUnit, enteredQty: fromMilli(BigInt(l.qty)), planId: null, counterAccount: item.cogsAccount });
        returns.push({ lineNo: l.lineNo, moveId });
        const d = { [INV_DIM]: inv.invoiceId, [ITEM_DIM]: item.itemId, [MOVE_DIM]: moveId };
        if (value) lines.push(L(item.inventoryAccount, value, d), L(item.cogsAccount, -value, d));
      }
      validates(ctx.state, date, lines, checks);
      return { title: `Cancel sales invoice ${inv.number}`, summary: `${rs(inv.total)} to ${inv.customerName} reversed; the number stays, marked cancelled. ${i.reason}`, checks, amountPaise: BigInt(inv.total),
        actions: blocked(checks) ? [] : [postJ(journalId, date, `Sales invoice ${inv.number} cancelled: ${i.reason}`, lines, "journal"), ...moves.map(moved),
          ext("cancelled", { invoiceId: inv.invoiceId, date, reason: i.reason, journalId, returnMoves: returns })],
        data: { invoiceId: inv.invoiceId, number: inv.number, journalId }, links };
    },
  };
  /**
   * FIN-REV-02: revenue earned on approved contracts by a date, obligation by obligation (see contracts.ts). Posts, per
   * contract, Cr revenue for what was earned since the last recognition, and moves the contract liability and contract
   * asset to the contract's net position (billed − earned). Obligations past their date without evidence go to review.
   */
  const RecInput = z.object({ asOf: IsoDate, contractIds: z.array(Id).optional().describe("default: every approved contract") });
  const recognise: OpDef<z.infer<typeof RecInput>> = {
    name: "recognise_contract_revenue", title: "Recognise revenue earned on contracts", kind: "write", gate: "policy",
    description: "Recognise the revenue earned by a date on approved revenue contracts (Ind AS 115 / IFRS 15): point-in-time obligations on delivery or acceptance evidence, service obligations in equal monthly amounts over their period, milestones on their evidence. Invoices under a contract sit in the contract liability until earned; revenue earned before it is billed is a contract asset. An obligation past its date without evidence goes to review, never assumed. Unapproved contracts earn nothing.",
    input: RecInput,
    async plan(ctx, i): Promise<Draft> {
      const st = await svc.state(ctx.tenant, ctx.book), checks: Check[] = [];
      const all = [...st.contracts.values()].filter((c) => !i.contractIds || i.contractIds.includes(c.contractId));
      for (const id of i.contractIds ?? []) if (!st.contracts.has(id)) checks.push({ label: `Contract ${id} exists`, ok: false, blocking: true });
      const unapproved = all.filter((c) => !c.approvedBy);
      if (unapproved.length) checks.push({ label: "Contracts awaiting a second person's approval earn nothing", ok: false, blocking: false, detail: unapproved.map((c) => c.contractId).join(", ") });
      const lines: Line[] = [], rows: string[][] = [], reviews: string[][] = [], recs: Record<string, unknown>[] = [];
      const ids: string[] = [];
      let total = 0n;
      for (const c of all.filter((x) => x.approvedBy && x.start <= i.asOf)) {
        const e = earnings(c, i.asOf), pos = position(ctx.state, c.contractId);
        for (const x of e) {
          if (x.review) reviews.push([c.contractId, x.description, x.review]);
          rows.push([c.contractId, x.description, x.basis.replace(/_/g, " "), x.price.toString(), x.earned.toString(), x.recognised.toString(), x.delta.toString(), x.basisText]);
        }
        const earned = e.reduce((t, x) => t + x.earned, 0n), delta = earned - pos.recognised;
        const net = pos.billed - earned, lt = net > 0n ? net : 0n, at = net < 0n ? -net : 0n;
        const dl = pos.liability - lt, da = at - pos.asset;
        if (delta === 0n && dl === 0n && da === 0n) continue;
        const cd = { [CONTRACT_DIM]: c.contractId };
        if (dl) lines.push(L(CONTRACT_LIABILITY, dl, cd));
        if (da) lines.push(L(CONTRACT_ASSET, da, cd));
        for (const x of e) if (x.delta) lines.push(L(c.obligations.find((o) => o.obligationId === x.obligationId)!.revenueAccount, -x.delta, { ...cd, [OBLIGATION_DIM]: x.obligationId }));
        recs.push({ contractId: c.contractId, asOf: i.asOf, byObligation: e.filter((x) => x.delta).map((x) => ({ obligationId: x.obligationId, amount: x.delta.toString() })),
          liability: lt.toString(), asset: at.toString(), after: c.recognitions.length });
        ids.push(c.contractId);
        total += delta;
      }
      if (reviews.length) checks.push({ label: "Obligations past their date without performance evidence go to review", ok: false, blocking: false, detail: `${reviews.length} obligation(s): nothing is recognised for them until evidence is recorded` });
      const journalId = jid(ctx, `revenue/${i.asOf}/${ids.join(",")}`);
      const { state, actions } = withAccounts(ctx.state, lines.map((l) => l.accountId));
      if (lines.length) validates(state, i.asOf, lines, checks);
      return { title: `Contract revenue to ${i.asOf}: ${rs(total)} across ${ids.length} contract(s)`,
        summary: lines.length ? `Revenue earned since the last recognition ${rs(total)}; contract liabilities and assets moved to each contract's net position.` : "Nothing new is earned on approved contracts by this date.",
        checks, amountPaise: total < 0n ? -total : total,
        actions: blocked(checks) || !lines.length ? [] : [...actions, postJ(journalId, i.asOf, `Revenue recognised on contracts to ${i.asOf} (Ind AS 115)`, lines, "journal"),
          ...recs.map((r) => ext("recognised", { ...r, journalId }))],
        sections: [{ title: "Obligations", kind: "table", columns: ["Contract", "Obligation", "Basis", "Price", "Earned to date", "Recognised before", "Now", "Why"], money: [3, 4, 5, 6], rows },
          ...(reviews.length ? [{ title: "For review: no evidence", kind: "table" as const, columns: ["Contract", "Obligation", "Why"], rows: reviews }] : [])],
        data: { journalId, contracts: ids, total: total.toString() }, links };
    },
  };
  return [invoice, creditNote, cancel, recognise];
}

export const salesExtension = (svc: SalesService): ExtensionHandler => async (tx, ctx, a) => {
  try { return await svc.record(tx, ctx, a.kind, a.payload as Record<string, unknown>); }
  catch (e) { if (e instanceof SalesError) throw new OpsError(e.code, `${e.message} (nothing was applied)`, e.status); throw e; }
};

