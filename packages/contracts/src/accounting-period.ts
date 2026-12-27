import { isIsoDate } from "./dates.ts";
import { calendarOf, fiscalYearIn, type FiscalCalendar, type FiscalSpec } from "./fiscal-calendar.ts";
export interface AccountingPeriod { from: string; to: string; postingDate: string; asOf: string; today: string; fiscalYearStartMonth: number; fiscalCalendar?: FiscalCalendar; preset: string; postingLock?: "hard"|"soft"|"closed"|null }
export function accountingToday(now = new Date(), timeZone = "Asia/Kolkata"): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const part = (name: string) => parts.find(p => p.type === name)!.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}
const iso = (y: number, m: number, day: number) => new Date(Date.UTC(y,m,day)).toISOString().slice(0,10);
export function accountingPeriod(input: { from?: string; to?: string; asOf?: string; postingDate?: string; preset?: string }, today: string, spec: FiscalSpec = 4): AccountingPeriod {
  const cal = calendarOf(spec);
  if (!isIsoDate(today) || !Number.isInteger(cal.startMonth) || cal.startMonth<1 || cal.startMonth>12) throw Error("Invalid accounting calendar");
  // The year containing today, which may be a shorter transition year after a change of start month (fiscal-calendar.ts).
  const year=fiscalYearIn(cal,today), start=year.from, fyEnd=year.to;
  const y=Number(today.slice(0,4)), m=Number(today.slice(5,7))-1, sy=Number(start.slice(0,4)), sm=Number(start.slice(5,7))-1;
  const q=Math.floor(((y-sy)*12+m-sm)/3);
  let from=start,to=today;
  const preset=input.preset ?? "ytd";
  switch(preset) {
    case "today": from=today; break;
    case "yesterday": from=to=iso(y,m,Number(today.slice(8))-1); break;
    case "mtd": from=iso(y,m,1); break;
    case "last_month": from=iso(y,m-1,1);to=iso(y,m,0);break;
    case "qtd": from=iso(sy,sm+q*3,1);break;
    case "last_quarter": {
      if (q>0) { from=iso(sy,sm+(q-1)*3,1);to=iso(sy,sm+q*3,0); }
      else { const prev=fiscalYearIn(cal,iso(sy,sm,0)), py=Number(prev.from.slice(0,4)), pm=Number(prev.from.slice(5,7))-1;
        const lq=Math.floor(((sy-py)*12+sm-pm-1)/3); from=iso(py,pm+lq*3,1);to=iso(sy,sm,0); }
      break;
    }
    case "fy": to=fyEnd;break;
    case "last_fy": { const prev=fiscalYearIn(cal,iso(sy,sm,0)); from=prev.from;to=prev.to;break; }
    case "ytd": case "custom": break;
    default: throw Error("Choose a supported accounting period");
  }
  from=input.from ?? from;to=input.to ?? input.asOf ?? to;
  const postingDate=input.postingDate ?? today;
  for(const date of [from,to,postingDate]) if(!isIsoDate(date))throw Error("Use a valid calendar date (YYYY-MM-DD)");
  if(from>to)throw Error("The period start must be on or before its end");
  if(input.asOf && input.asOf!==to)throw Error("The as-of date must match the reporting end date");
  return {from,to,asOf:to,postingDate,today,fiscalYearStartMonth:Number(start.slice(5,7)),...(cal.transitions?.length?{fiscalCalendar:cal}:{}),preset};
}
