/** One authoritative book snapshot for monitor -> variance analysis -> dated ledger drill. No model or effects. */
import { isIsoDate } from "@kuber/contracts";
import { balancesFromState } from "@kuber/ops";
import type { BookState } from "@kuber/gl";
import type { Cell } from "./cell.ts";
export interface ReviewPeriod {from:string;to:string}
const day=(date:string,n:number)=>new Date(Date.parse(date+"T00:00:00Z")+n*86400000).toISOString().slice(0,10);
function validate(p:ReviewPeriod){if(!isIsoDate(p.from)||!isIsoDate(p.to)||p.from>p.to)throw new Error("Choose an ordered range of valid calendar dates.");}
export function comparativePeriod(p:ReviewPeriod):ReviewPeriod & {label:string}{
 validate(p);
 const [year,month]=p.from.split("-").map(Number);
 const end=new Date(Date.UTC(year!,month!,0)).toISOString().slice(0,10);
 if(p.from.endsWith("-01")&&p.to===end){const to=day(p.from,-1);return {from:to.slice(0,7)+"-01",to,label:"Previous calendar month"};}
 const days=Math.round((Date.parse(p.to+"T00:00:00Z")-Date.parse(p.from+"T00:00:00Z"))/86400000)+1;
 return {from:day(p.from,-days),to:day(p.from,-1),label:"Preceding equal-length period"};
}
function figures(s:BookState,p:ReviewPeriod){
 const movement=balancesFromState(s,{...p,excludeVoucher:"closing"}),stock=balancesFromState(s,{to:p.to});
 let income=0n,expenses=0n,cash=0n;
 for(const [id,a]of s.accounts){if(a.nature==="income")income-=movement.get(id)??0n;if(a.nature==="expense")expenses+=movement.get(id)??0n;if(a.isCashLike&&a.nature==="asset")cash+=stock.get(id)??0n;}
 return {income,expenses,cash,surplus:income-expenses,movement};
}
export async function financeReview(cell:Cell,tenant:string,book:string,principal:string,period:ReviewPeriod){
 await cell.identity.authorize(tenant,principal,"read",{book});validate(period);
 const state=await cell.gl.state(tenant,book);if(!state.exists)throw new Error("The selected book does not exist.");
 const comparison=comparativePeriod(period),current=figures(state,period),prior=figures(state,comparison);
 const q=new URLSearchParams({...period}).toString();
 const metrics=([['cash','Cash and bank','stock','/reports/balance-sheet'],['income','Income','flow','/reports/profit-and-loss'],['expenses','Expenses','flow','/reports/profit-and-loss'],['surplus','Period surplus','flow','/reports/profit-and-loss']] as const).map(([id,label,basis,path])=>({id,label,basis,current:current[id].toString(),prior:prior[id].toString(),change:(current[id]-prior[id]).toString(),href:path+'?'+q}));
 const expenses=[...state.accounts].filter(([,a])=>a.nature==="expense").map(([id,a])=>{const now=current.movement.get(id)??0n,before=prior.movement.get(id)??0n;return {accountId:id,name:a.name,current:now.toString(),prior:before.toString(),change:(now-before).toString(),href:'/ledger/'+encodeURIComponent(id)+'?'+q};}).filter(r=>r.current!=="0"||r.prior!=="0").sort((a,b)=>{const aa=BigInt(a.change),bb=BigInt(b.change),x=aa<0n?-aa:aa,y=bb<0n?-bb:bb;return x===y?a.accountId.localeCompare(b.accountId):x>y?-1:1;});
 return {period,comparison,metrics,expenses,ledgerSeq:state.seq,readAt:new Date().toISOString(),basis:"Live posted ledger; cash is a closing position, income and expenses are period movements. This is not a certified statement."};
}
