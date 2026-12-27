import { formatForeign } from "@kuber/contracts";
import { FinReportError } from "@kuber/reporting";
import { managementPack, type Figure } from "./management-pack.ts";
import type { Cell } from "./cell.ts";
import { statementPublication, type Publication, type PublicationSection } from "./report-publication.ts";

export const standaloneStatements = ["trial-balance","balance-sheet","profit-and-loss","cash-flow","fund-flow","management-pack"] as const;
type Kind = typeof standaloneStatements[number];
export async function standalonePublication(cell: Cell, tenant: string, principal: string, book: string, kind: Kind,
  from: string, to: string, currency?: string): Promise<Publication> {
  if (kind === "cash-flow" || kind === "fund-flow") {
    const b = await cell.reporting.fin.statements(tenant,book,{from,to,currency});
    const report = statementPublication(b);
    const statement = b.statements[kind === "cash-flow" ? "cashFlow" : "fundFlow"];
    report.title = statement.title;
    report.sections = report.sections.filter(s => s.title === statement.title);
    return report;
  }
  const gl = await cell.gl.state(tenant,book);
  if (!gl.exists) throw new FinReportError("no_book","Choose an existing book",404);
  const money = (x: string | bigint | null) => x == null ? "—" : formatForeign(BigInt(x),gl.config.functionalCurrency.code);
  if (kind !== "management-pack") {
    const s = await cell.reporting.statement(tenant,book,kind,{from,to,asOf:to});
    const basis = s.basis!;
    return { title:s.title, subtitle:book, notes:[`Projected journals ${basis.projectedSeq} / ${basis.ledgerSeq} · ${basis.fresh ? "Up to date" : "Partial projection"}`],
      sections:[{title:"Accounts",notes:[],columns:["Section","Account","Amount"],rows:s.rows.map(r => [r.section || "—",r.label,money(r.amount)])},
        {title:"Totals and checks",notes:[],columns:["Measure","Amount"],rows:Object.entries(s.totals).map(([label,value]) => [label,money(value)])}] };
  }
  const p = await managementPack(cell,tenant,principal,book,from,to,"report");
  const figures = (title: string, rows: Figure[]): PublicationSection => ({title,notes:[],columns:["Measure","Basis","Amount","Source"],
    rows:rows.map(f => [f.label,f.nature,f.amount && !/^-?\d+$/.test(f.amount) ? f.amount+" minor units" : money(f.amount),[f.source,f.note].filter(Boolean).join(" · ")])});
  return {title:"Management pack",subtitle:book + " · " + from + " – " + to,notes:["Ledger sequence " + p.ledgerSeq],sections:[
    figures("Results",p.results.figures),{title:"Results by account",notes:[],columns:["Account","Actual","Budget","Variance","Prior","Forecast"],
      rows:p.results.rows.map(r => [r.name,money(r.actual),money(r.budget),money(r.variance),money(r.prior),money(r.forecast)])},
    figures("Cash headroom",p.cash.shortfall ? [...p.cash.figures,p.cash.shortfall] : p.cash.figures),figures("Overdue balances",p.overdue.figures),
    ...(["receivables","payables"] as const).map(side => ({title:"Largest overdue "+side,notes:[],columns:["Party","Document","Due","Days overdue","Open"],
      rows:p.overdue[side].map(i=>[i.party ?? "—",i.docNo ?? "—",i.dueDate ?? "—",String(i.daysOverdue),money(i.open)])})),
    figures("Working capital",p.workingCapital.figures),{title:"Current ratio",notes:[p.workingCapital.currentRatio ?? p.workingCapital.currentRatioNote ?? "Unavailable"],columns:[],rows:[]},
    {title:"Debt facilities",notes:[],columns:["Lender","Limit","Drawn","Undrawn"],rows:p.debt.facilities.map(f=>[f.lender,money(f.limit),money(f.drawn),money(f.undrawn)])},
    {title:"Covenants",notes:[],columns:["Covenant","Metric","Value","Threshold","Status"],rows:p.debt.covenants.map(c=>[c.name,c.metricId,c.value ?? "—",c.comparator+" "+c.threshold,[c.status,c.reason].filter(Boolean).join(" · ")])},
    figures("Capital expenditure",p.capex),figures("Forecast risks",p.risks),figures("Scenarios",p.scenarios),
    {title:"Corrective actions",notes:[],columns:["Action","Owner","Due","Status"],rows:p.actions.map(a=>[a.title,a.owner,a.due,a.status])}] };
}
