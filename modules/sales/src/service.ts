/**
 * Sales invoicing (FIN-REV-03, laksh 3 November 2026): one stream per book (`<tenant>/sales/<book>`).
 *
 *   Settings     the seller's GSTIN and state, the invoice and credit note prefixes, whether e-invoicing applies, the
 *                receivable and revenue accounts, rounding to the rupee and the HSN digits required (sales.manage).
 *   Invoice      issued by the operation issue_sales_invoice: customer, place of supply, lines (stock items from a location,
 *                or services and non-stock goods) with HSN or SAC, quantity, price, discount and GST rate. One journal:
 *                Dr the customer (doc = invoice number, due date), Cr revenue, Cr output CGST/SGST or IGST, rounding; and
 *                for stock lines Dr cost of goods sold, Cr inventories at FIFO or weighted-average cost (a stock issue).
 *                Numbers are consecutive within the financial year and checked again inside the commit, so two plans
 *                can never take one number and no number is skipped.
 *   Credit note  against one invoice, for goods returned (back into stock at the cost they went out at) or a price
 *                reduction; tax reversed at the invoice's rates and split, never more than was invoiced, and not after
 *                30 November following the financial year (CGST Act s.34(2)).
 *   Cancel       a whole invoice nothing has been received or credited against: its number is kept with the reason.
 *   E-invoice    when the seller must e-invoice, a document is "IRN pending" until its IRN and acknowledgement are
 *                recorded; an outage leaves it visibly pending, never silently issued.
 * Every journal line carries salesinv=<invoice> (and salescn=<note>), so revenue, tax and cost by document are read
 * from the ledger.
 */
import type { TransactionSql } from "postgres";
import type { Envelope, EventData } from "@kuber/contracts";
import type { EventStore, ModuleGuard } from "@kuber/eventstore";
import { BILL_DIM, type BookState, type GeneralLedger } from "@kuber/gl";
import { fromMilli } from "@kuber/stock";
import { B2CL_LIMIT, fyOf, gstinValid, STATE_CODES } from "./gst.ts";
import { earnings, position, type Contract } from "./contracts.ts";

export class SalesError extends Error {
  constructor(public code: string, message: string, public status = 409) { super(message); }
}
export const salesStream = (tenant: string, book: string) => `${tenant}/sales/${book}`;
export const INV_DIM = "salesinv", CN_DIM = "salescn";

export type Settings = Omit<EventData<"SalesSettingsSet">, "bookId"> & { by: string };
export type Invoice = EventData<"SalesInvoiceIssued"> & { by: string; cancelled: (EventData<"SalesInvoiceCancelled"> & { by: string }) | null; irn: EventData<"SalesIrnRecorded"> | null };
export type CreditNote = EventData<"SalesCreditNoteIssued"> & { by: string; irn: EventData<"SalesIrnRecorded"> | null };
export interface SalesState { version: number; settings: Settings | null; invoices: Map<string, Invoice>; notes: Map<string, CreditNote>; contracts: Map<string, Contract> }
const empty = (): SalesState => ({ version: 0, settings: null, invoices: new Map(), notes: new Map(), contracts: new Map() });

function evolve(s: SalesState, e: Envelope): SalesState {
  const n = { ...s, version: e.streamVersion }, by = e.meta.principal;
  switch (e.type) {
    case "SalesSettingsSet": { const { bookId: _b, ...d } = e.data as EventData<"SalesSettingsSet">; n.settings = { ...d, by }; break; }
    case "SalesInvoiceIssued": { const d = e.data as EventData<"SalesInvoiceIssued">; n.invoices = new Map(s.invoices).set(d.invoiceId, { ...d, by, cancelled: null, irn: null }); break; }
    case "SalesInvoiceCancelled": { const d = e.data as EventData<"SalesInvoiceCancelled">, i = s.invoices.get(d.invoiceId);
      if (i) n.invoices = new Map(s.invoices).set(d.invoiceId, { ...i, cancelled: { ...d, by } }); break; }
    case "SalesCreditNoteIssued": { const d = e.data as EventData<"SalesCreditNoteIssued">; n.notes = new Map(s.notes).set(d.noteId, { ...d, by, irn: null }); break; }
    case "SalesIrnRecorded": { const d = e.data as EventData<"SalesIrnRecorded">;
      const i = s.invoices.get(d.docId), c = s.notes.get(d.docId);
      if (i) n.invoices = new Map(s.invoices).set(d.docId, { ...i, irn: d });
      if (c) n.notes = new Map(s.notes).set(d.docId, { ...c, irn: d });
      break; }
    case "SalesContractDefined": { const d = e.data as EventData<"SalesContractDefined">;
      n.contracts = new Map(s.contracts).set(d.contractId, { ...d, by, definedAt: e.recordedAt, approvedBy: null, approvedAt: null, approvalNote: null, evidence: [], recognitions: [] }); break; }
    case "SalesContractApproved": { const d = e.data as EventData<"SalesContractApproved">, c = s.contracts.get(d.contractId);
      if (c) n.contracts = new Map(s.contracts).set(d.contractId, { ...c, approvedBy: by, approvedAt: e.recordedAt, approvalNote: d.note }); break; }
    case "SalesPerformanceRecorded": { const d = e.data as EventData<"SalesPerformanceRecorded">, c = s.contracts.get(d.contractId);
      if (c) n.contracts = new Map(s.contracts).set(d.contractId, { ...c, evidence: [...c.evidence, { ...d, by }] }); break; }
    case "SalesRevenueRecognised": { const d = e.data as EventData<"SalesRevenueRecognised">, c = s.contracts.get(d.contractId);
      if (c) n.contracts = new Map(s.contracts).set(d.contractId, { ...c, recognitions: [...c.recognitions, { ...d, by }] }); break; }
  }
  return n;
}
export async function salesState(store: EventStore, tenant: string, book: string, tx?: TransactionSql) {
  return (await store.readStream(tenant, salesStream(tenant, book), 0, tx)).reduce(evolve, empty());
}

/** The next number of a series in the financial year of `date` (1 for the first), from every document already issued. */
export function nextSeq(st: SalesState, series: "invoice" | "credit_note", date: string) {
  const fy = fyOf(date).label;
  const docs = series === "invoice" ? [...st.invoices.values()] : [...st.notes.values()];
  return docs.filter((d) => d.fiscalYear === fy).reduce((m, d) => Math.max(m, d.seq), 0) + 1;
}

/** Quantities and taxable value of an invoice line already credited (by notes before `exceptNote`). */
export function credited(st: SalesState, invoiceId: string, lineNo: number) {
  let qty = 0n, taxable = 0n, cgst = 0n, sgst = 0n, igst = 0n, cost = 0n;
  for (const n of st.notes.values()) if (n.invoiceId === invoiceId) for (const l of n.lines) if (l.lineNo === lineNo) {
    qty += BigInt(l.qty); taxable += BigInt(l.taxable); cgst += BigInt(l.cgst); sgst += BigInt(l.sgst); igst += BigInt(l.igst); cost += BigInt(l.cost ?? "0");
  }
  return { qty, taxable, cgst, sgst, igst, cost };
}

/** What is still open on an invoice's receivable line in the ledger (its own amount plus settlements naming it). */
export function openOn(gl: BookState, inv: Pick<Invoice, "journalId" | "partyId">, account: string) {
  const j = gl.journals.get(inv.journalId);
  if (!j) return 0n;
  let open = j.lines.filter((l) => l.accountId === account && l.partyId === inv.partyId && !l.dimensions?.[BILL_DIM]).reduce((t, l) => t + BigInt(l.amount), 0n);
  for (const x of gl.journals.values()) for (const l of x.lines)
    if (l.accountId === account && l.partyId === inv.partyId && l.dimensions?.[BILL_DIM] === inv.journalId) open += BigInt(l.amount);
  return open;
}

export interface SalesDeps { store: EventStore; gl: GeneralLedger; guard: ModuleGuard; clock: () => string;
  /** The customer as of a date: name, kind, GSTIN and credit days from the party master. */
  party: (tenant: string, partyId: string, date: string) => Promise<{ name: string; kind: string; gstin: string | null; creditDays: number | null } | null>;
  /** Stock item names, for the margin report. */
  itemNames?: (tenant: string, book: string) => Promise<Map<string, string>> }

export class SalesService {
  constructor(public d: SalesDeps) {}
  state(tenant: string, book: string, tx?: TransactionSql) { return salesState(this.d.store, tenant, book, tx); }
  private async run(tenant: string, book: string, principal: string, action: string, decide: (s: SalesState) => { type: string; data: unknown }[], tx?: TransactionSql) {
    const go = async (t: TransactionSql) => {
      await this.d.guard.permit(tenant, principal, action, { book }, t);
      const stream = salesStream(tenant, book);
      await t`SELECT pg_advisory_xact_lock(hashtextextended(${stream}, 0))`;
      const s = await this.state(tenant, book, t);
      const events = decide(s);
      if (!events.length) return s;
      const written = await this.d.store.append("sales", tenant, { streamId: stream, expected: s.version, events: events as never }, { principal }, t);
      return written.reduce(evolve, s);
    };
    return tx ? go(tx) : this.d.store.tenantTx(tenant, go);
  }

  /** The seller's GST registration, number series and accounts for this book. */
  async setSettings(tenant: string, book: string, principal: string, x: Omit<Settings, "by">) {
    const gl = await this.d.gl.state(tenant, book);
    if (!gl.exists) throw new SalesError("no_book", `book ${book} does not exist`, 404);
    if (x.gstin && !gstinValid(x.gstin)) throw new SalesError("bad_gstin", `${x.gstin} is not a valid GSTIN (shape, state code or check digit)`, 400);
    if (x.gstin && x.gstin.slice(0, 2) !== x.stateCode) throw new SalesError("bad_state", `the GSTIN ${x.gstin} is registered in state ${x.gstin.slice(0, 2)}, not ${x.stateCode}`, 400);
    if (!STATE_CODES[x.stateCode] || x.stateCode === "96") throw new SalesError("bad_state", `${x.stateCode} is not a state or union territory code`, 400);
    if (x.invoicePrefix === x.creditNotePrefix) throw new SalesError("bad_series", "invoices and credit notes need different prefixes", 400);
    for (const p of [x.invoicePrefix, x.creditNotePrefix]) if (!/^[A-Z0-9-]{1,5}$/.test(p)) throw new SalesError("bad_series", `${p}: a prefix is 1 to 5 capitals, digits or hyphens (a number is at most 16 characters)`, 400);
    const recv = gl.accounts.get(x.receivableAccount);
    if (!recv?.isControl || recv.nature !== "asset") throw new SalesError("bad_account", `${x.receivableAccount} is not a receivables control account of this book`, 400);
    const rev = gl.accounts.get(x.revenueAccount);
    if (rev && rev.nature !== "income") throw new SalesError("bad_account", `${x.revenueAccount} is not an income account`, 400);
    const s = await this.run(tenant, book, principal, "sales.manage", (st) => {
      const old = st.settings;
      if (old && st.invoices.size && (old.gstin !== x.gstin || old.stateCode !== x.stateCode)) {
        // A change of registration is a new registration: new series for the new GSTIN, never renumbering what was issued.
        if (old.invoicePrefix === x.invoicePrefix) throw new SalesError("series_in_use", "invoices were issued under the old registration: give the new registration its own invoice prefix", 409);
      }
      return [{ type: "SalesSettingsSet", data: { ...x, bookId: book } }];
    });
    return s.settings!;
  }

  /** The e-invoice registration number and acknowledgement of an invoice or credit note (IRP), once. */
  async recordIrn(tenant: string, book: string, principal: string, x: { docId: string; irn: string; ackNo: string; ackDate: string }) {
    const s = await this.run(tenant, book, principal, "sales.manage", (st) => {
      const doc = st.invoices.get(x.docId) ?? st.notes.get(x.docId);
      if (!doc) throw new SalesError("no_document", `no invoice or credit note ${x.docId}`, 404);
      if (doc.irn) throw new SalesError("irn_recorded", `the IRN of ${doc.number} is already recorded`);
      if ("cancelled" in doc && doc.cancelled) throw new SalesError("cancelled", `${doc.number} is cancelled`);
      if (!/^[0-9a-f]{64}$/i.test(x.irn)) throw new SalesError("bad_irn", "an IRN is 64 hexadecimal characters", 400);
      return [{ type: "SalesIrnRecorded", data: { ...x, irn: x.irn.toLowerCase(), bookId: book, kind: st.invoices.has(x.docId) ? "invoice" : "credit_note" } }];
    });
    return s.invoices.get(x.docId) ?? s.notes.get(x.docId)!;
  }

  // ---------------------------------------------------------------- FIN-REV-01/02: revenue contracts

  /**
   * The accounting owner (sales.manage) records a contract: its terms and obligations, each with its price excluding GST and
   * the recognition basis chosen, and why. It earns nothing until a second person approves it.
   */
  async defineContract(tenant: string, book: string, principal: string, x: Omit<EventData<"SalesContractDefined">, "bookId" | "total">) {
    const gl = await this.d.gl.state(tenant, book);
    if (!gl.exists) throw new SalesError("no_book", `book ${book} does not exist`, 404);
    const party = await this.d.party(tenant, x.partyId, x.start);
    if (!party || (party.kind !== "customer" && party.kind !== "both")) throw new SalesError("bad_party", `${x.partyId} is not a customer`, 400);
    if (x.end < x.start) throw new SalesError("bad_dates", "the contract ends before it starts", 400);
    const ids = new Set<string>();
    for (const o of x.obligations) {
      if (ids.has(o.obligationId)) throw new SalesError("bad_obligation", `obligation ${o.obligationId} is listed twice`, 400);
      ids.add(o.obligationId);
      if (BigInt(o.price) <= 0n) throw new SalesError("bad_obligation", `${o.description}: give a price above zero (excluding GST)`, 400);
      const acct = gl.accounts.get(o.revenueAccount);
      if (acct && acct.nature !== "income") throw new SalesError("bad_account", `${o.revenueAccount} is not an income account`, 400);
      if (o.basis === "straight_line") {
        const s = o.start ?? x.start, e = o.end ?? x.end;
        if (e < s) throw new SalesError("bad_dates", `${o.description}: the service period ends before it starts`, 400);
      }
      if (o.basis === "milestone") {
        if (!o.milestones.length) throw new SalesError("bad_obligation", `${o.description}: a milestone obligation needs its milestones`, 400);
        const sum = o.milestones.reduce((t, m) => t + BigInt(m.amount), 0n);
        if (sum !== BigInt(o.price)) throw new SalesError("bad_obligation", `${o.description}: the milestones come to ${sum} paise, the price is ${o.price}`, 400);
      } else if (o.milestones.length) throw new SalesError("bad_obligation", `${o.description}: only a milestone obligation has milestones`, 400);
    }
    const total = x.obligations.reduce((t, o) => t + BigInt(o.price), 0n);
    const s = await this.run(tenant, book, principal, "sales.manage", (st) => {
      const old = st.contracts.get(x.contractId);
      if (old) throw new SalesError("contract_exists", `contract ${x.contractId} already exists${old.approvedBy ? " and is approved" : ""}; give a new id for a modification`);
      return [{ type: "SalesContractDefined", data: { ...x, bookId: book, total: total.toString() } }];
    });
    return s.contracts.get(x.contractId)!;
  }

  /** A second person approves the recognition basis (plan.approve, never the person who defined it). */
  async approveContract(tenant: string, book: string, principal: string, contractId: string, note: string | null) {
    const s = await this.run(tenant, book, principal, "plan.approve", (st) => {
      const c = st.contracts.get(contractId);
      if (!c) throw new SalesError("no_contract", `no contract ${contractId}`, 404);
      if (c.approvedBy) return [];
      if (c.by === principal) throw new SalesError("maker_checker", "the person who defined a contract cannot approve its recognition basis", 403);
      return [{ type: "SalesContractApproved", data: { contractId, bookId: book, note: note?.trim() || null } }];
    });
    return s.contracts.get(contractId)!;
  }

  /** Evidence that an obligation (or one milestone) was satisfied: a delivery, an acceptance or a milestone sign-off. */
  async recordPerformance(tenant: string, book: string, principal: string, x: Omit<EventData<"SalesPerformanceRecorded">, "bookId" | "evidenceId">) {
    const s = await this.run(tenant, book, principal, "sales.manage", (st) => {
      const c = st.contracts.get(x.contractId);
      if (!c) throw new SalesError("no_contract", `no contract ${x.contractId}`, 404);
      const o = c.obligations.find((y) => y.obligationId === x.obligationId);
      if (!o) throw new SalesError("no_obligation", `contract ${x.contractId} has no obligation ${x.obligationId}`, 404);
      if (o.basis === "straight_line") throw new SalesError("bad_evidence", `${o.description} is earned over time, month by month: it takes no completion evidence`, 400);
      if (o.basis === "milestone" && (x.kind !== "milestone" || !o.milestones.some((m) => m.milestoneId === x.milestoneId)))
        throw new SalesError("bad_evidence", `name one of ${o.description}'s milestones`, 400);
      if (o.basis === "point_in_time" && x.kind === "milestone") throw new SalesError("bad_evidence", "record a delivery or an acceptance for this obligation", 400);
      if (c.evidence.some((e) => e.obligationId === x.obligationId && (e.milestoneId ?? null) === (x.milestoneId ?? null))) throw new SalesError("evidence_exists", "evidence for this is already recorded");
      if (x.evidence.trim().length < 3) throw new SalesError("bad_evidence", "say what evidences it: the delivery note, the acceptance email, the sign-off", 400);
      const evidenceId = `${x.contractId}:${x.obligationId}:${x.milestoneId ?? x.kind}`;
      return [{ type: "SalesPerformanceRecorded", data: { ...x, milestoneId: x.milestoneId ?? null, evidence: x.evidence.trim(), evidenceId, bookId: book } }];
    });
    return s.contracts.get(x.contractId)!;
  }

  /** Contracts with what each obligation has earned at `asOf`, and the contract liability or asset in the books. */
  async contracts(tenant: string, book: string, principal: string, asOf: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    const [gl, st] = await Promise.all([this.d.gl.state(tenant, book), this.state(tenant, book)]);
    return [...st.contracts.values()].map((c) => {
      const e = earnings(c, asOf), pos = position(gl, c.contractId);
      const earned = e.reduce((t, x) => t + x.earned, 0n);
      return { ...c, asOf, obligationsEarned: e.map((x) => ({ ...x, price: x.price.toString(), earned: x.earned.toString(), recognised: x.recognised.toString(), delta: x.delta.toString() })),
        earned: earned.toString(), billed: pos.billed.toString(), recognised: pos.recognised.toString(), liability: pos.liability.toString(), asset: pos.asset.toString(),
        toRecognise: (earned - pos.recognised).toString(), status: !c.approvedBy ? "awaiting_approval" : earned === BigInt(c.total) && pos.recognised === earned ? "complete" : "active" };
    });
  }

  /** Ops extension: invoices, credit notes and cancellations, in the same commit as their journal. */
  async record(tx: TransactionSql, ctx: { tenant: string; book: string; principal: string; planId: string }, kind: string, p: Record<string, unknown>) {
    const types: Record<string, string> = { invoiced: "SalesInvoiceIssued", credited: "SalesCreditNoteIssued", cancelled: "SalesInvoiceCancelled" };
    if (kind === "recognised") {
      await this.run(ctx.tenant, ctx.book, ctx.principal, "read", (st) => {
        const c = st.contracts.get(String(p.contractId));
        if (!c) throw new SalesError("no_contract", `no contract ${p.contractId}`, 404);
        if (c.recognitions.some((r) => r.journalId === p.journalId)) return [];
        if (!c.approvedBy) throw new SalesError("not_approved", `contract ${c.contractId} is not approved`);
        // Re-checked under the lock: nothing was recognised for this contract since the plan was prepared.
        if (c.recognitions.length !== Number(p.after)) throw new SalesError("recognised_meanwhile", `revenue on ${c.contractId} was recognised while this plan waited: prepare it again`);
        const { after: _a, ...data } = p;
        return [{ type: "SalesRevenueRecognised", data: { ...data, bookId: ctx.book, planId: ctx.planId } }];
      }, tx);
      return `Sales: revenue recognised on contract ${p.contractId}`;
    }
    if (!types[kind]) throw new SalesError("bad_ext", `unknown sales action ${kind}`);
    await this.run(ctx.tenant, ctx.book, ctx.principal, "read", (st) => {
      if (kind === "invoiced" || kind === "credited") {
        const id = String(kind === "invoiced" ? p.invoiceId : p.noteId);
        if ((kind === "invoiced" ? st.invoices : st.notes).has(id)) return [];
        // Re-checked under the stream lock: the number is still the next one of its series and year.
        const want = nextSeq(st, kind === "invoiced" ? "invoice" : "credit_note", String(p.date));
        if (Number(p.seq) !== want) throw new SalesError("number_taken", `${p.number} was taken by another document while this one waited: prepare it again for number ${want}`);
        if (kind === "credited") {
          const inv = st.invoices.get(String(p.invoiceId));
          if (!inv || inv.cancelled) throw new SalesError("no_invoice", "the invoice is cancelled or missing");
          for (const l of p.lines as { lineNo: number; qty: string; taxable: string }[]) {
            const line = inv.lines.find((x) => x.lineNo === l.lineNo)!, c = credited(st, inv.invoiceId, l.lineNo);
            if (c.qty + BigInt(l.qty) > BigInt(line.qty) || c.taxable + BigInt(l.taxable) > BigInt(line.taxable))
              throw new SalesError("over_credit", `line ${l.lineNo} of ${inv.number} would be credited beyond what was invoiced`);
          }
        }
      } else {
        const inv = st.invoices.get(String(p.invoiceId));
        if (!inv) throw new SalesError("no_invoice", `no invoice ${p.invoiceId}`, 404);
        if (inv.cancelled) return [];
        if ([...st.notes.values()].some((n) => n.invoiceId === inv.invoiceId)) throw new SalesError("credited", `${inv.number} has credit notes: it is not cancelled`);
      }
      return [{ type: types[kind]!, data: { ...p, bookId: ctx.book, planId: ctx.planId } }];
    }, tx);
    return `Sales: ${kind} recorded`;
  }

  /** Invoices, credit notes, what is pending an IRN, the GST summary of a period and gross margin by item. */
  async view(tenant: string, book: string, principal: string, from: string, to: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    const [gl, st, names] = await Promise.all([this.d.gl.state(tenant, book), this.state(tenant, book), this.d.itemNames?.(tenant, book) ?? new Map<string, string>()]);
    return salesView(gl, st, from, to, names);
  }
}

const sum = <T>(xs: T[], f: (x: T) => bigint) => xs.reduce((t, x) => t + f(x), 0n);
export function salesView(gl: BookState, st: SalesState, from: string, to: string, names: Map<string, string> = new Map()) {
  const recv = st.settings?.receivableAccount ?? "DEBTORS";
  const inRange = (d: string) => d >= from && d <= to;
  const invoices = [...st.invoices.values()].sort((a, b) => b.date.localeCompare(a.date) || b.seq - a.seq).map((i) => {
    const open = i.cancelled ? 0n : openOn(gl, i, recv);
    return { ...i, open: open.toString(), status: i.cancelled ? "cancelled" : open === 0n ? "settled" : open < BigInt(i.total) ? "part_settled" : "open",
      irnStatus: !i.irnRequired ? "not_required" : i.irn ? "registered" : i.cancelled ? "cancelled" : "pending" };
  });
  const notes = [...st.notes.values()].sort((a, b) => b.date.localeCompare(a.date) || b.seq - a.seq).map((n) => ({ ...n,
    invoiceNumber: st.invoices.get(n.invoiceId)?.number ?? n.invoiceId, irnStatus: !n.irnRequired ? "not_required" : n.irn ? "registered" : "pending" }));
  // GST summary of the period (the outward-supply figures GSTR-1 and GSTR-3B table 3.1 are built from).
  const live = invoices.filter((i) => inRange(i.date) && i.status !== "cancelled"), cns = notes.filter((n) => inRange(n.date));
  const tax = (x: { cgst: string; sgst: string; igst: string }) => BigInt(x.cgst) + BigInt(x.sgst) + BigInt(x.igst);
  const section = (xs: typeof live) => ({ count: xs.length, taxable: sum(xs, (x) => BigInt(x.taxable)).toString(), cgst: sum(xs, (x) => BigInt(x.cgst)).toString(),
    sgst: sum(xs, (x) => BigInt(x.sgst)).toString(), igst: sum(xs, (x) => BigInt(x.igst)).toString() });
  const exp = live.filter((i) => i.supplyType.startsWith("export")), sez = live.filter((i) => i.supplyType.startsWith("sez"));
  const dom = live.filter((i) => i.supplyType === "domestic");
  const b2b = dom.filter((i) => i.customerGstin), b2cl = dom.filter((i) => !i.customerGstin && i.interState && BigInt(i.total) > B2CL_LIMIT);
  const b2cs = dom.filter((i) => !i.customerGstin && !b2cl.includes(i));
  const hsn = new Map<string, { hsn: string; rateBp: number; qty: bigint; taxable: bigint; cgst: bigint; sgst: bigint; igst: bigint }>();
  const addHsn = (code: string, bp: number, sign: bigint, l: { qty: string; taxable: string; cgst: string; sgst: string; igst: string }) => {
    const k = `${code}|${bp}`, r = hsn.get(k) ?? { hsn: code, rateBp: bp, qty: 0n, taxable: 0n, cgst: 0n, sgst: 0n, igst: 0n };
    r.qty += sign * BigInt(l.qty); r.taxable += sign * BigInt(l.taxable); r.cgst += sign * BigInt(l.cgst); r.sgst += sign * BigInt(l.sgst); r.igst += sign * BigInt(l.igst);
    hsn.set(k, r);
  };
  for (const i of live) for (const l of i.lines) addHsn(l.hsn, l.rateBp, 1n, l);
  for (const n of cns) { const inv = st.invoices.get(n.invoiceId)!; for (const l of n.lines) { const il = inv.lines.find((x) => x.lineNo === l.lineNo)!; addHsn(il.hsn, il.rateBp, -1n, l); } }
  const outputTax = sum(live, (i) => tax(i)) - sum(cns, (n) => tax(n));
  let glOutput = 0n;
  for (const j of gl.journals.values()) if (inRange(j.txnDate)) for (const l of j.lines) if (OUTPUT_ACCOUNTS.has(l.accountId)) glOutput -= BigInt(l.amount);
  const docs = (xs: { number: string; seq: number; fiscalYear: string; date: string }[], cancelled: number) => xs.length ? { from: xs.reduce((a, b) => (b.seq < a.seq ? b : a)).number,
    to: xs.reduce((a, b) => (b.seq > a.seq ? b : a)).number, total: xs.length, cancelled } : null;
  const periodInv = invoices.filter((i) => inRange(i.date));
  // Gross margin by item: revenue net of credit notes, less the cost of goods that went out net of those that came back.
  const margin = new Map<string, { itemId: string; name: string; qty: bigint; revenue: bigint; cost: bigint }>();
  const m = (id: string) => margin.get(id) ?? (margin.set(id, { itemId: id, name: names.get(id) ?? id, qty: 0n, revenue: 0n, cost: 0n }).get(id)!);
  for (const i of live) for (const l of i.lines) if (l.itemId) { const r = m(l.itemId); r.qty += BigInt(l.qty); r.revenue += BigInt(l.taxable); r.cost += BigInt(l.cost ?? "0"); }
  for (const n of cns) { const inv = st.invoices.get(n.invoiceId)!; for (const l of n.lines) { const il = inv.lines.find((x) => x.lineNo === l.lineNo)!;
    if (il.itemId) { const r = m(il.itemId); r.qty -= BigInt(l.qty); r.revenue -= BigInt(l.taxable); r.cost -= BigInt(l.cost ?? "0"); } } }
  return {
    from, to, settings: st.settings, invoices, creditNotes: notes,
    irnPending: [...invoices.filter((i) => i.irnStatus === "pending").map((i) => ({ docId: i.invoiceId, kind: "invoice", number: i.number, date: i.date, total: i.total })),
      ...notes.filter((n) => n.irnStatus === "pending").map((n) => ({ docId: n.noteId, kind: "credit_note", number: n.number, date: n.date, total: n.total }))],
    gst: { b2b: section(b2b), b2cl: section(b2cl), b2cs: section(b2cs), exports: section(exp), sez: section(sez),
      creditNotes: { count: cns.length, taxable: sum(cns, (n) => BigInt(n.taxable)).toString(), cgst: sum(cns, (n) => BigInt(n.cgst)).toString(), sgst: sum(cns, (n) => BigInt(n.sgst)).toString(), igst: sum(cns, (n) => BigInt(n.igst)).toString() },
      hsn: [...hsn.values()].sort((a, b) => a.hsn.localeCompare(b.hsn) || a.rateBp - b.rateBp).map((r) => ({ hsn: r.hsn, rateBp: r.rateBp, qty: fromMilli(r.qty), taxable: r.taxable.toString(), cgst: r.cgst.toString(), sgst: r.sgst.toString(), igst: r.igst.toString() })),
      documents: { invoices: docs(periodInv, periodInv.filter((i) => i.status === "cancelled").length), creditNotes: docs(cns, 0) },
      outputTax: outputTax.toString(), glOutput: glOutput.toString(), ties: outputTax === glOutput },
    margin: [...margin.values()].map((r) => ({ itemId: r.itemId, name: r.name, qty: fromMilli(r.qty), revenue: r.revenue.toString(), cost: r.cost.toString(), margin: (r.revenue - r.cost).toString(),
      marginBp: r.revenue > 0n ? Number(((r.revenue - r.cost) * 10_000n) / r.revenue) : null })).sort((a, b) => a.name.localeCompare(b.name)),
    totals: { invoiced: sum(live, (i) => BigInt(i.total)).toString(), credited: sum(cns, (n) => BigInt(n.total)).toString(), open: sum(invoices, (i) => BigInt(i.open)).toString() },
  };
}

/** Output tax accounts the sales operations post to. */
export const CGST_OUT = "CGSTOUT", SGST_OUT = "SGSTOUT", IGST_OUT = "IGSTOUT";
export const OUTPUT_ACCOUNTS = new Set([CGST_OUT, SGST_OUT, IGST_OUT]);

