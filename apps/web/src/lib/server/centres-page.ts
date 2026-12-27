import {error,fail} from '@sveltejs/kit';
import {api,members,ApiError} from './api';
import {accountingPeriod,accountingToday} from '@kuber/contracts';
import type {RequestEvent} from '@sveltejs/kit';
export async function loadCentres({locals,url}:Pick<RequestEvent,'locals'|'url'>){
 const s=locals.session!,me=await members(s).me(),book=url.searchParams.get('book')??s.book??'';if(!book)return {book,centres:null,report:null,reportError:null,canManage:me.permissions.includes('centre.manage'),canRead:me.permissions.includes('read'),period:accountingPeriod({},accountingToday()),kind:'cost'};
 if(!/^[A-Za-z0-9_.:@+-]{1,200}$/.test(book))throw error(400,'Choose a valid book.');
 const a=api(s),centres=await a.centres(book),period=locals.accounting??accountingPeriod({from:url.searchParams.get('from')??undefined,to:url.searchParams.get('to')??undefined},accountingToday()),kind=url.searchParams.get('kind')==='profit'?'profit':'cost';
 let report=null,reportError:null|string=null;if(me.permissions.includes('read')&&centres.installed[kind+'-centres'])try{report=await a.centreReport(book,kind,period);}catch(e){reportError=e instanceof Error?e.message:'The report is unavailable.';}
 return {book,centres,report,reportError,period,kind,canManage:me.permissions.includes('centre.manage'),canRead:me.permissions.includes('read')};
}
export async function configureCentreAction({locals,request}:Pick<RequestEvent,'locals'|'request'>){const f=await request.formData(),book=String(f.get('book')??'');try{await api(locals.session!).configureCentre(book,{kind:String(f.get('kind')),code:String(f.get('code')).trim().toUpperCase(),name:String(f.get('name')),parent:String(f.get('parent')??'')||null,owner:String(f.get('owner')),activeFrom:String(f.get('activeFrom')),activeTo:String(f.get('activeTo')??'')||null,revision:Number(f.get('revision')??0),reason:String(f.get('reason')),commandId:String(f.get('commandId'))});return {message:'Centre configuration saved.'};}catch(e){return fail(e instanceof ApiError?e.status:422,{message:e instanceof Error?e.message:'Centre configuration failed.'});}}
