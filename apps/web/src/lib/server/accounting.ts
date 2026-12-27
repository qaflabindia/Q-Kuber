import { error, type RequestEvent } from "@sveltejs/kit";
import { accountingPeriod, type AccountingPeriod } from "@kuber/contracts/accounting-period";
import { api } from "./api";
import { cookieOptions } from "./session";
const COOKIE="kuber_accounting_period";
export async function accountingFor(event: RequestEvent): Promise<AccountingPeriod> {
  const session=event.locals.session!;
  const base=await api(session).accountingContext(session.book!);
  let stored: Partial<AccountingPeriod>={};
  try { const value=JSON.parse(event.cookies.get(COOKIE)??"null");if(value?.tenant===session.tenant&&value.book===session.book)stored=value; } catch {}
  const keys=["from","to","postingDate","preset"] as const;
  const input: Record<string,string>={};
  for(const key of keys) if(typeof stored[key]==="string" && (!["from","to"].includes(key)||stored.preset==="custom"))input[key]=stored[key]!;
  if((event.url.searchParams.has("from")||event.url.searchParams.has("to"))&&!event.url.searchParams.has("preset"))input.preset="custom";
  if(event.url.searchParams.has("preset")) {delete input.from;delete input.to;}
  for(const key of keys) if(event.url.searchParams.has(key))input[key]=event.url.searchParams.get(key)!;
  if(event.url.searchParams.has("to")&&!event.url.searchParams.has("from")&&input.from&&input.from>input.to!) {
    try {input.from=accountingPeriod({},input.to!,base.fiscalCalendar??base.fiscalYearStartMonth).from;}catch{}
  }
  let selected: AccountingPeriod;
  try {selected=accountingPeriod(input,base.today,base.fiscalCalendar??base.fiscalYearStartMonth);}catch(e){throw error(400,e instanceof Error?e.message:"Invalid accounting period");}
  const locks=base.locks as {periodEnd:string;level:"hard"|"soft"}[];
  const closes=base.closes as {periodEnd:string}[];
  selected.postingLock=closes.some(c=>c.periodEnd>=selected.postingDate)?"closed":locks.some(l=>l.level==="hard"&&l.periodEnd>=selected.postingDate)?"hard":locks.some(l=>l.periodEnd>=selected.postingDate)?"soft":null;
  if(keys.some(key=>event.url.searchParams.has(key)))event.cookies.set(COOKIE,JSON.stringify({...selected,tenant:session.tenant,book:session.book}),cookieOptions);
  return selected;
}
export function saveAccounting(event: Pick<RequestEvent,"locals"|"cookies">, value: Pick<AccountingPeriod,"from"|"to"|"postingDate">) {
  const session=event.locals.session!;
  event.cookies.set(COOKIE,JSON.stringify({...value,preset:"custom",tenant:session.tenant,book:session.book}),cookieOptions);
}
