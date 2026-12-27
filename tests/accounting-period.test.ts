import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { accountingPeriod, accountingToday, uuid } from "@kuber/contracts";
import { Copilot, buildServer, periodIn, route, type Cell } from "@kuber/core";
import { parseChat } from "@kuber/channels";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell } from "./helpers.ts";

describe("accounting calendar and period semantics",()=>{
  it.each([
    ["ytd",4,"2026-10-27","2026-04-01","2026-10-27"],
    ["ytd",1,"2026-10-27","2026-01-01","2026-10-27"],
    ["last_month",4,"2024-03-05","2024-02-01","2024-02-29"],
    ["last_month",4,"2026-01-03","2025-12-01","2025-12-31"],
    ["qtd",2,"2026-01-15","2025-11-01","2026-01-15"],
    ["last_quarter",2,"2026-02-10","2025-11-01","2026-01-31"],
    ["last_fy",7,"2026-07-01","2025-07-01","2026-06-30"],
    ["fy",1,"2026-10-27","2026-01-01","2026-12-31"],
  ])("%s for fiscal month %s on %s",(preset,month,today,from,to)=>{
    const p=accountingPeriod({preset},String(today),Number(month));expect(p.from).toBe(from);expect(p.to).toBe(to);expect(p.postingDate).toBe(today);
  });
  it("keeps posting/recognition date independent from report range",()=>{
    const p=accountingPeriod({from:"2026-09-01",to:"2026-09-30",postingDate:"2026-10-27"},"2026-10-27");
    expect(p.asOf).toBe("2026-09-30");expect(p.postingDate).toBe("2026-10-27");
  });
  it.each([{from:"2026-02-30"},{to:"2026-13-01"},{postingDate:"2025-02-29"},{from:"2026-10-01",to:"2026-09-30"}])("rejects invalid or reversed input %j", input=>expect(()=>accountingPeriod(input,"2026-10-27")).toThrow());
  it("uses India accounting date at a UTC day boundary",()=>expect(accountingToday(new Date("2026-10-26T20:00:00Z"))).toBe("2026-10-27"));
  it("to-date agent phrases never silently include the rest of the month/year",()=>{
    expect(periodIn("MTD","2026-10-10")?.to).toBe("2026-10-10");expect(periodIn("YTD","2026-10-10")?.to).toBe("2026-10-10");
    expect(periodIn("last quarter","2026-02-10",2)).toMatchObject({from:"2025-11-01",to:"2026-01-31"});
  });
  it("uses selected periods for unspecified questions but explicit periods win",()=>{
    const options={selectedPeriod:{from:"2026-09-01",to:"2026-09-30"},postingDate:"2026-09-30"};
    expect(route("show P&L","2026-10-27",[],options)).toMatchObject({kind:"read",calls:[{args:{from:"2026-09-01",to:"2026-09-30"}}]});
    expect(route("show P&L August 2026","2026-10-27",[],options)).toMatchObject({kind:"read",calls:[{args:{from:"2026-08-01",to:"2026-08-31"}}]});
    expect(route("balance sheet as of 2026-08-31","2026-10-27",[],options)).toMatchObject({calls:[{args:{asOf:"2026-08-31"}}]});
    expect(route("group balance sheet FY 2026-27","2026-10-27",[],{...options,fyStartMonth:7})).toMatchObject({calls:[{args:{periodEnd:"2027-06-30"}}]});
    expect(route("balance sheet","2026-10-27",[],options)).toMatchObject({calls:[{args:{asOf:"2026-09-30"}}]});
    expect(route("P&L from 2026-10-01 to 2026-09-01","2026-10-27",[],options).kind).toBe("clarify");
    expect(route("record 50 to rent from cash on 31 Feb 2026","2026-10-27",[],options).kind).toBe("clarify");
  });
  it("explicit capture dates are not confused with amounts or a selected default",()=>{
    expect(parseChat("On 2026-09-30 paid 450 to plumber via bank","2026-10-27")).toMatchObject({txnDate:"2026-09-30",amount:"45000"});
    expect(parseChat("Paid 450 yesterday to plumber via bank","2026-10-27")?.txnDate).toBe("2026-10-26");
    const accounts=[{id:"BIZEXP",name:"Business expense",nature:"expense"},{id:"BANK",name:"Bank",nature:"asset",cash:true}];
    expect(route("Record 450 printer ink to BIZEXP from BANK today","2026-10-27",accounts,{postingDate:"2026-09-30"})).toMatchObject({intents:[{input:{date:"2026-10-27"}}]});
    expect(route("Record 450 printer ink to BIZEXP from BANK","2026-10-27",accounts,{postingDate:"2026-09-30"})).toMatchObject({intents:[{input:{date:"2026-09-30"}}]});
  });

});

const T="period-ui",B="main",P="superuser:period";let cell:Cell,stop:()=>Promise<void>,app:ReturnType<typeof buildServer>,send:ReturnType<typeof signedInject>,pilot:Copilot;
const post=async(date:string,amount:string)=>cell.gl.execute(T,B,{kind:"PostJournal",journalId:uuid(),txnDate:date,narration:"Period fixture",voucherType:"journal",lines:[{accountId:"BIZEXP",amount,dimensions:{}},{accountId:"BANK",amount:(-BigInt(amount)).toString(),dimensions:{}}]},{principal:P});
beforeAll(async()=>{
  ({cell,stop}=await startCell({value:"2026-10-27"}));await enrol(cell,T,[P]);await cell.gl.openBook(T,B,T,"freelancer",P);
  await post("2026-08-31","10000");await post("2026-10-01","30000");await post("2026-09-30","20000");await post("2026-09-01","5000");await cell.settle();
  pilot=new Copilot(cell,null,null,()=>"2026-10-27");app=buildServer(cell,{auth:{secret:CORE_AUTH_SECRET},clock:()=>"2026-10-27",copilot:pilot});send=signedInject(app);
});
afterAll(async()=>{await app?.close();await stop?.();});
const get=(path:string)=>send({tenant:T,principal:P,method:"GET",url:`/v1/tenants/${T}/books/${B}${path}`});
describe("posting-date and period flow through APIs and agent",()=>{
  it("filters posting dates before pagination, including backdated journals",async()=>{
    const page=await get("/journals?from=2026-09-01&to=2026-09-30&limit=1");expect(page.statusCode).toBe(200);expect(page.json()[0].txn_date).toBe("2026-09-01");
    const next=await get(`/journals?from=2026-09-01&to=2026-09-30&limit=1&before=${page.json()[0].seq}`);expect(next.json()[0].txn_date).toBe("2026-09-30");
  });
  it("preserves opening and full-period closing balances in a filtered ledger",async()=>{
    const balance=await get("/accounts/BIZEXP/period-balances?from=2026-09-01&to=2026-09-30");expect(balance.json()).toEqual({opening:"10000",closing:"35000",debits:"25000",credits:"0"});
    const page=await get("/accounts/BIZEXP/lines?from=2026-09-01&to=2026-09-30&envelope=true&limit=1");expect(page.json().items[0].running).toBe("15000");
    const next=await get(`/accounts/BIZEXP/lines?from=2026-09-01&to=2026-09-30&envelope=true&limit=1&after=${encodeURIComponent(page.json().next)}`);expect(next.json().items[0].running).toBe("35000");
  });
  it("returns historical account balances without later postings",async()=>{
    const response=await get("/accounts?asOf=2026-09-30");expect(response.json().find((a:{account_id:string})=>a.account_id==="BIZEXP").balance).toBe("35000");
  });
  it("rejects invalid and reversed reporting dates instead of ignoring them",async()=>{
    for(const path of ["/journals?from=2026-02-30","/journals?from=2026-10-01&to=2026-09-30","/reports/profit-and-loss?from=2026-10-01&to=2026-09-30","/statements?from=2026-10-01&to=2026-09-30"])
      expect((await get(path)).statusCode).toBe(400);
  });
  it("allows explicit agent selection changes without posting or changing authority",async()=>{
    const result=await pilot.ask({tenant:T,book:B,principal:P},"Set reporting period to September 2026");
    expect(result.accountingContextChanged).toBe(true);expect(result.accountingContext).toMatchObject({from:"2026-09-01",to:"2026-09-30"});expect(result.cards).toEqual([]);
    const date=await pilot.ask({tenant:T,book:B,principal:P},"Set posting date to 2026-09-30",[],{accounting:result.accountingContext!});expect(date.accountingContext?.postingDate).toBe("2026-09-30");
  });
  it("keeps concurrent agent contexts isolated and binds read tools to the selected period",async()=>{
    const results=await Promise.all(["09","10"].map(month=>pilot.ask({tenant:T,book:B,principal:P},"show P&L",[],{accounting:{from:`2026-${month}-01`,to:`2026-${month}-${month==="09"?"30":"31"}`,postingDate:"2026-10-27"}})));
    expect(results[0]!.cards[0]?.data).toMatchObject({from:"2026-09-01",to:"2026-09-30"});expect(results[1]!.cards[0]?.data).toMatchObject({from:"2026-10-01",to:"2026-10-31"});
  });
  it("uses period-specific dashboard figures rather than an all-time position",async()=>{
    const plan=await cell.ops.plan(T,B,P,"dashboard",{from:"2026-09-01",to:"2026-09-30"});
    expect((plan.data as {kpis:{cash:string;expenses:string}}).kpis).toMatchObject({cash:"-35000",expenses:"25000"});
  });
  it("changing posting-date selection cannot bypass a locked period",async()=>{
    await cell.gl.execute(T,B,{kind:"LockPeriod",periodEnd:"2026-09-30",level:"hard"},{principal:P});
    await expect(post("2026-09-30","1000")).rejects.toMatchObject({code:"period_hard_locked"});
    const result=await pilot.ask({tenant:T,book:B,principal:P},"Set posting date to 2026-09-30");
    expect(result.accountingContext?.postingDate).toBe("2026-09-30");expect(result.cards).toEqual([]);
    expect((await get("/accounts/BIZEXP/period-balances?from=2026-09-01&to=2026-09-30")).json().closing).toBe("35000");
  });

});
