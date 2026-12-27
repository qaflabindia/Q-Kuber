import { z } from "zod";
import { formatForeign, INVOICE_COLUMNS, IsoDate, JOURNAL_COLUMNS, PUBLICATION_FORMATS, REPORT_NAMES } from "@kuber/contracts";
import { minorAt, p4 } from "@kuber/purchasing";
import type { BookState } from "@kuber/gl";
import { FinReportError } from "@kuber/reporting";
import type { Cell } from "./cell.ts";
import type { Publication, PublicationSection } from "./report-publication.ts";

export const Layout = z.strictObject({
  kind: z.enum(REPORT_NAMES_KEYS()), from: IsoDate, to: IsoDate, format: z.enum(PUBLICATION_FORMATS),
  title: z.string().trim().max(100).default(""), account: z.string().max(100).default(""), party: z.string().max(100).default(""),
  columns: z.array(z.string().max(30)).max(12).default([]), period: z.string().max(16).default(""),
  reference: z.string().trim().max(200).default(""), schedule: z.string().max(250000).default(""),
}).refine(q => q.from <= q.to, "Choose a valid date range");
function REPORT_NAMES_KEYS() { return Object.keys(REPORT_NAMES) as [keyof typeof REPORT_NAMES, ...(keyof typeof REPORT_NAMES)[]]; }
export type Layout = z.infer<typeof Layout>;
export const invalid = (message: string): never => { throw new FinReportError("invalid_report", message, 422); };
type Row = Record<string, string>;
function table(title: string, columns: readonly string[], q: Layout, rows: Row[], notes: string[]): PublicationSection {
  const selected = q.columns.length ? q.columns : [...columns];
  if (selected.some(c => !columns.includes(c)) || new Set(selected).size !== selected.length) invalid("Choose distinct columns from this register");
  return { title, columns: selected, notes, rows: rows.map(row => selected.map(c => row[c] ?? "—")) };
}
const inside = (date: string, q: Layout) => date >= q.from && date <= q.to;

export function ledgerSections(gl: BookState, q: Layout): PublicationSection[] {
  const single = q.kind === "cash" || q.kind === "bank";
  const account = q.account || (q.kind === "cash" ? "CASH" : q.kind === "bank" ? "BANK" : "");
  if (account && !gl.accounts.has(account)) invalid("Choose a posting account in this book");
  if (single && !gl.accounts.get(account)?.isCashLike) invalid("Choose the cash or bank posting account for this register");
  if (q.kind === "party" && !q.party) invalid("Choose the party whose ledger you want");
  if (q.kind === "subledger" && account && !gl.accounts.get(account)?.isControl) invalid("Choose a subledger control account");
  const groups = new Map<string, { label: string; opening: bigint; movements: { date: string; amount: bigint; row: Row }[] }>();
  const fmt = (v: bigint) => formatForeign(v, gl.config.functionalCurrency.code);
  const balance = (v: bigint) => fmt(v < 0n ? -v : v) + (v < 0n ? " Cr" : " Dr");
  for (const [journalId, j] of gl.journals) {
    if (j.txnDate > q.to) continue;
    for (const l of j.lines) {
      if ((account && l.accountId !== account) || (q.party && l.partyId !== q.party)) continue;
      const a = gl.accounts.get(l.accountId);
      if (q.kind === "subledger" && !a?.isControl) continue;
      const subParty = q.kind === "subledger" ? l.partyId ?? "" : "";
      const key = JSON.stringify([l.accountId, subParty]);
      let group = groups.get(key);
      if (!group) {
        group = { label: [a?.name, l.accountId, subParty].filter(Boolean).join(" · "), opening: 0n, movements: [] };
        groups.set(key, group);
      }
      const amount = BigInt(l.amount);
      if (j.txnDate < q.from) group.opening += amount;
      else group.movements.push({ date: j.txnDate, amount, row: { Date: j.txnDate, Voucher: j.voucherType, Document: journalId,
        Party: l.partyId ?? "—", Narration: j.narration, Status: j.provisional ? "Provisional" : "Posted",
        Debit: amount > 0n ? fmt(amount) : "—", Credit: amount < 0n ? fmt(-amount) : "—" } });
    }
  }
  const sections: PublicationSection[] = [];
  for (const g of [...groups.values()].sort((a,b) => a.label.localeCompare(b.label))) {
    if (!g.opening && !g.movements.length) continue;
    let net = g.opening, debit = 0n, credit = 0n;
    const rows = g.movements.sort((a,b) => a.date.localeCompare(b.date)).map(m => {
      net += m.amount;
      if (m.amount >= 0n) debit += m.amount; else credit -= m.amount;
      return { ...m.row, Balance: balance(net) };
    });
    sections.push(table(g.label, JOURNAL_COLUMNS, q, rows, ["Opening " + balance(g.opening), `Movement · debit ${fmt(debit)} · credit ${fmt(credit)}`, "Closing " + balance(net)]));
  }
  return sections;
}

export async function registerPublication(cell: Cell, tenant: string, book: string, principal: string, q: Layout): Promise<Publication> {
  const gl = await cell.gl.state(tenant, book);
  if (!gl.exists) invalid("Choose an existing book");
  const report: Publication = { title: q.title || REPORT_NAMES[q.kind], subtitle: `${book} · ${q.from} – ${q.to}`,
    notes: [REPORT_NAMES[q.kind], ...(q.party ? ["Party · " + q.party] : [])], sections: [] };
  const rows: Row[] = [];
  if (q.kind === "sales") {
    const sales = await cell.sales.view(tenant, book, principal, q.from, q.to);
    const cur = gl.config.functionalCurrency.code;
    const parents = new Map(sales.invoices.map(i => [i.invoiceId, i]));
    for (const i of [...sales.invoices, ...sales.creditNotes]) {
      const credit = "noteId" in i;
      const party = credit ? parents.get(i.invoiceId)?.partyId : i.partyId;
      if (!inside(i.date, q) || (q.party && q.party !== party)) continue;
      const sign = credit ? -1n : 1n;
      const fmt = (n: bigint) => formatForeign(sign * n, cur);
      rows.push({ Date: i.date, Document: i.number, Party: party ?? "—", Particulars: credit ? "Credit note · " + i.invoiceNumber : "Invoice",
        Currency: cur, Taxable: fmt(BigInt(i.taxable)), Tax: fmt(BigInt(i.cgst)+BigInt(i.sgst)+BigInt(i.igst)), Amount: fmt(BigInt(i.total)),
        Status: credit ? "Issued" : i.status });
    }
    report.notes.push("Sales-module invoices and credit notes. Document status is current. Cancelled invoices retain their original face value.");
  } else if (q.kind === "purchases") {
    const purchasing = await cell.purchasing.view(tenant, book, principal);
    for (const order of purchasing.orders) {
      if (q.party && q.party !== order.partyId) continue;
      const cur = order.currency, fmt = (n: bigint) => formatForeign(n, cur);
      for (const i of order.invoices.filter(x => inside(x.date,q))) {
        for (const l of i.lines) {
          const base = minorAt(BigInt(l.qty), p4(l.price), cur), tax = BigInt(l.fx?.tax ?? l.tax);
          rows.push({ Date: i.date, Document: i.number, Party: order.partyId, Particulars: `${order.number} · line ${l.lineNo}`,
            Currency: cur, Taxable: fmt(base), Tax: fmt(tax), Amount: fmt(base+tax), Status: i.released?.lineNos.includes(l.lineNo) ? "released" : l.status });
        }
        if (BigInt(i.freight)) rows.push({ Date: i.date, Document: i.number, Party: order.partyId, Particulars: "Freight", Currency: cur,
          Amount: fmt(BigInt(i.freight)), Status: i.freightHeld && !i.released?.freight ? "held" : "matched" });
      }
      for (const ret of order.returns) if (ret.creditNote && inside(ret.creditNote.date,q))
        rows.push({ Date: ret.creditNote.date, Document: ret.creditNote.number, Party: order.partyId, Particulars: "Supplier credit note",
          Currency: gl.config.functionalCurrency.code, Amount: formatForeign(-BigInt(ret.creditNote.amount), gl.config.functionalCurrency.code), Status: "Recorded" });
    }
    report.notes.push("Purchasing-module supplier invoices by order line, freight and recorded supplier credit notes. Held lines are identified separately.");
  } else {
    report.notes.push(`Posted ledger · sequence ${gl.seq} · ${gl.config.functionalCurrency.code}`);
    report.sections = ledgerSections(gl, q);
    if (!report.sections.length) report.notes.push("No opening balance or movements matched this selection.");
    return report;
  }
  rows.sort((a,b) => a.Date!.localeCompare(b.Date!) || a.Document!.localeCompare(b.Document!));
  report.sections.push(table("Documents", INVOICE_COLUMNS, q, rows, [rows.length + " rows"]));
  return report;
}
