import { formatINR, parseAmount, PAYROLL_FIELDS, REPORT_NAMES } from "@kuber/contracts";
import { parseCsv } from "@kuber/reporting";
import type { Cell } from "./cell.ts";
import { invalid, type Layout } from "./accounting-registers.ts";
import type { Publication, PublicationSection } from "./report-publication.ts";

const monthly = /^\d{4}-(0[1-9]|1[0-2])$/;
const external = (kind: Layout["kind"]): kind is keyof typeof PAYROLL_FIELDS => kind === "itr" || kind === "epfo" || kind === "esi";
export const isStatutory = (kind: Layout["kind"]) => external(kind) || ["GSTR-1","GSTR-3B","26Q"].includes(kind);
const amount = (v: string, signed = false) => {
  if (!(signed ? /^-?\d{1,16}(\.\d{1,2})?$/ : /^\d{1,16}(\.\d{1,2})?$/).test(v)) invalid("Amounts must be rupees with at most two decimal places");
  return parseAmount(v);
};

export function importedSchedule(q: Layout): PublicationSection[] {
  if (!external(q.kind)) return invalid("Unknown schedule");
  const itr = q.kind === "itr", epf = q.kind === "epfo";
  if (!q.reference) invalid("Give the taxpayer/form or establishment and payroll source reference");
  if (itr ? !q.period.trim() : !monthly.test(q.period)) invalid(itr ? "Specify the applicable tax or assessment year" : "Specify the wage month as YYYY-MM");
  const fields = [...PAYROLL_FIELDS[q.kind]];
  const [header, ...rows] = parseCsv(q.schedule.replace(/^\uFEFF/,"").trim());
  if (JSON.stringify(header?.map(x=>x.trim())) !== JSON.stringify(fields) || !rows.length) invalid("Upload the schedule with the displayed column headers and at least one data row");
  const ids = new Set<string>(), totals = new Map<string,bigint>();
  const moneyColumns = itr ? [2] : epf ? [2,3,4,5,6,7,8] : [3,4,5];
  const monthDays = itr ? 0 : new Date(Date.UTC(Number(q.period.slice(0,4)), Number(q.period.slice(5)), 0)).getUTCDate();
  const clean = rows.map((raw, index) => {
    const row = raw.map(x => x.trim());
    if (row.length !== fields.length || !row[0] || !row[1] || row.some(x => x.length > 240 || /[\x00-\x1F]/.test(x))) invalid("Invalid schedule row " + (index+2));
    if (itr) {
      if (!row[3]) invalid("Each income tax schedule amount needs a source reference");
    } else {
      const id = row[0]!;
      if (!(epf ? /^\d{12}$/ : /^\d{10}$/).test(id) || ids.has(id)) invalid("Check the member number and duplicate rows at line " + (index+2));
      ids.add(id);
      const days = row[epf ? 9 : 2]!;
      if (!/^\d{1,2}$/.test(days) || Number(days) > monthDays) invalid("Paid or NCP days must fit the wage month");
      if (!epf && Number(days) === 0 && !row[6]) invalid("Supply the reason for zero paid days");
    }
    for (const col of moneyColumns) {
      const value = amount(row[col]!, itr);
      if (!itr) totals.set(fields[col]!, (totals.get(fields[col]!) ?? 0n) + value);
      row[col] = formatINR(value);
    }
    return row;
  });
  const sections: PublicationSection[] = [{ title: itr ? "Return schedules" : "Member contributions", columns: fields, rows: clean,
    notes: [q.reference, `${rows.length} supplied rows. Amounts reproduced from the preparer's source.`] }];
  if (totals.size) sections.unshift({title:"Control totals",notes:[],columns:["Payroll control","Total"],rows:[...totals].map(([k,v])=>[k,formatINR(v)])});
  return sections;
}

export async function statutoryPublication(cell: Cell, tenant: string, book: string, principal: string, q: Layout): Promise<Publication> {
  const report: Publication = {title:q.title || REPORT_NAMES[q.kind],subtitle:book + " · " + q.period,notes:[REPORT_NAMES[q.kind]],sections:[]};
  if (external(q.kind)) {
    report.notes.push("Preparation copy · supplied schedule. Filing and acknowledgement are recorded with the relevant authority.");
    report.sections = importedSchedule(q);
    return report;
  }
  const form = q.kind;
  if (form !== "GSTR-1" && form !== "GSTR-3B" && form !== "26Q") return invalid("Choose a statutory return");
  if (!(form === "26Q" ? /^\d{4}-Q[1-4]$/ : monthly).test(q.period)) invalid(form === "26Q" ? "Use the financial-year quarter, e.g. 2026-Q1" : "Use the GST month YYYY-MM");
  const stored = (await cell.tax.returns(tenant,book,principal)).find(r => r.form === form && r.period === q.period);
  const current = await cell.tax.compute(tenant, book, form, q.period);
  const counts = new Set(["invoices","b2b","withoutPan","deductees"]);
  const totalsSection = (title: string, totals: Record<string,string | undefined>, notes: string[]): PublicationSection =>
    ({title, columns:["Control","Count or amount in INR"], notes, rows:Object.entries(totals).flatMap(([k,v]) => v === undefined ? [] : [[k, counts.has(k) ? v : formatINR(BigInt(v))]])});
  if (stored) for (const v of stored.versions) {
    const notes = [`Prepared by ${v.preparedBy} · ${v.preparedAt}`, "Content SHA-256 " + v.contentHash];
    if (v.ackNo) notes.push("Acknowledgement " + v.ackNo + " · " + v.ackDate);
    if (v.rejection) notes.push(v.rejection);
    report.sections.push(totalsSection(`Recorded return v${v.version} · ${v.status}`, v.totals, notes));
  }
  report.notes.push(stored ? "Recorded version totals appear separately from the current books." : "Working paper · no prepared return recorded for this period.");
  report.sections.push(totalsSection("Current books · working figures", current.totals, []));
  const moneyKeys = new Set(["taxable","tax","total","base","tds","bookTax","statementTax","claimable","amount"]);
  for (const [title,entries] of [["Current supporting lines", current.lines], ["Challans", "challans" in current ? current.challans : []]] as const) {
    if (!entries?.length) continue;
    const keys = [...new Set(entries.flatMap(r => Object.keys(r)))];
    report.sections.push({ title, notes:["Supporting data at export time. Monetary source fields use paise unless labelled INR."], columns:keys,
      rows: entries.map(r => keys.map(k => { const v = (r as Record<string,unknown>)[k]; return v == null ? "—" : moneyKeys.has(k) && /^-?\d+$/.test(String(v)) ? formatINR(BigInt(String(v))) : typeof v === "object" ? JSON.stringify(v) : String(v); })) });
  }
  return report;
}
