import {canonical} from "@kuber/contracts";
import {z} from 'zod';
import {createHash, randomUUID} from 'node:crypto';
import {IdentityError} from '@kuber/identity';
import {Id,IsoDate,type Account,type EventData,type Line} from '@kuber/contracts';
import type {EventStore} from '@kuber/eventstore';
import type {TransactionSql} from 'postgres';
import type {Cell} from '../cell.ts';
import type { BookState } from '@kuber/gl';
import type { ExtensionHandler, OpDef } from '@kuber/ops';
import {activeCentreComponents,developmentProjection,developmentStream} from './development.ts';
import {centreReportOracle,type CentreReportInput} from './centre-profile.ts';
export const CentreKind=z.enum(['cost','profit']);
const Code=z.string().regex(/^[A-Z][A-Z0-9_-]{0,39}$/).refine(x=>x!=='UNASSIGNED','UNASSIGNED is reserved');
const CentreFields=z.strictObject({kind:CentreKind,code:Code,name:z.string().trim().min(1).max(200),parent:Code.nullable().default(null),owner:z.string().trim().min(1).max(200),activeFrom:IsoDate,activeTo:IsoDate.nullable().default(null),revision:z.number().int().nonnegative(),reason:z.string().trim().min(3).max(1000)});
const datesInOrder = (x: z.output<typeof CentreFields>) => !x.activeTo || x.activeTo >= x.activeFrom;
const CentreProposal = CentreFields.refine(datesInOrder, 'End date precedes start');
export const CentreConfiguration = CentreFields.extend({commandId:z.string().uuid()}).refine(datesInOrder, 'End date precedes start');
export type Centre=EventData<'ManagedCentreConfigured'>;
const stream=(tenant:string,book:string)=>`${tenant}/centres/${book}`;
async function centreState(store:EventStore,tenant:string,book:string,tx?:TransactionSql){const events=await store.readStream(tenant,stream(tenant,book),0,tx),map=new Map<string,Centre>();for(const e of events)if(e.type==='ManagedCentreConfigured'){const d=e.data as Centre;map.set(d.kind+':'+d.code,d);}return {events,map};}
export async function centreCatalogue(cell:Cell,tenant:string,principal:string,book:string){await cell.identity.authorize(tenant,principal,'self',{book});try{await cell.identity.authorize(tenant,principal,'read',{book});}catch{await cell.identity.authorize(tenant,principal,'centre.manage',{book});}const s=await centreState(cell.store,tenant,book);return {items:[...s.map.values()].sort((a,b)=>a.kind.localeCompare(b.kind)||a.code.localeCompare(b.code)),version:s.events.length,installed:Object.fromEntries(await activeCentreComponents(cell,tenant,book))};}
export async function configureCentre(cell:Cell,tenant:string,principal:string,book:string,input:unknown,dryRun=false){
 const body = CentreConfiguration.parse(input);
 return cell.gl.transact(tenant,book,b=>configureCentreInBook(cell,tenant,principal,book,body,b,dryRun));
}

async function configureCentreInBook(cell: Cell, tenant: string, principal: string, book: string, body: z.output<typeof CentreConfiguration>, b: { tx: TransactionSql; state: BookState }, dryRun = false) {
  const requestHash=createHash('sha256').update(JSON.stringify(body)).digest('hex');
  await b.tx`SELECT pg_advisory_xact_lock(hashtextextended(${'identity:'+tenant},0))`;await cell.identity.authorize(tenant,principal,'centre.manage',{book},b.tx);if(!b.state.exists)throw new IdentityError('book_not_found','Book not found',404);
  const installed=await activeCentreComponents(cell,tenant,book,b.tx);if(!installed.has(body.kind==='cost'?'cost-centres':'profit-centres'))throw new IdentityError('centre_component_not_installed','Release the verified component before configuration',409);
  const s=await centreState(cell.store,tenant,book,b.tx),prior=s.events.find(e=>e.meta.commandId===body.commandId);if(prior){const d=prior.data as Centre;if(d.requestHash!==requestHash)throw new IdentityError('command_conflict','This command ID was used for different configuration',409);return d;}
  const old=s.map.get(body.kind+':'+body.code);if((old?.revision??0)!==body.revision)throw new IdentityError('centre_revision_conflict','Centre already exists or changed. Refresh its current revision.',409);
  const parent=body.parent?s.map.get(body.kind+':'+body.parent):null;if(body.parent&&!parent)throw new IdentityError('centre_parent_missing','Parent centre does not exist',422);
  let cursor=parent;const visited=new Set([body.code]);while(cursor){if(visited.has(cursor.code))throw new IdentityError('centre_cycle','Centre hierarchy cannot contain a cycle',422);visited.add(cursor.code);cursor=cursor.parent?s.map.get(body.kind+':'+cursor.parent):undefined;}
  const covers=(p:{activeFrom:string;activeTo:string|null},c:{activeFrom:string;activeTo:string|null})=>p.activeFrom<=c.activeFrom&&(!p.activeTo||!!c.activeTo&&c.activeTo<=p.activeTo);
  if(parent&&!covers(parent,body))throw new IdentityError('centre_parent_dates','Parent dates must cover the child dates',422);
  for(const child of s.map.values())if(child.kind===body.kind&&child.parent===body.code&&!covers(body,child))throw new IdentityError('centre_child_dates','Existing child dates would be invalid',422);
  const dimension=body.kind==='cost'?'costCentre':'profitCentre';for(const journal of b.state.journals.values())if(journal.lines.some(l=>l.dimensions?.[dimension]===body.code)&&(journal.txnDate<body.activeFrom||!!body.activeTo&&journal.txnDate>body.activeTo))throw new IdentityError('centre_history_conflict','These dates would invalidate posted history',409);
  const {commandId,revision,...fields}=body;const data:Centre={...fields,revision:revision+1,bookId:book,requestHash};
  if(dryRun)return data;
  await cell.store.append('gl',tenant,{streamId:stream(tenant,book),expected:s.events.length,events:[{type:'ManagedCentreConfigured',data}]},{principal,commandId},b.tx);return data;
}

export function centreOperation(cell: Cell): OpDef<z.output<typeof CentreProposal>> {
  return {
    name: 'prepare_centre', kind: 'write', gate: 'human', title: 'Stage dimension master',
    description: 'Stage a cost or profit centre dimension master for human approval. Use the existing centre catalogue for codes and parents. Ask for the name, code, owner, effective start date and reason if missing. Use revision 0 to create; use the existing revision to amend. Return the staged plan for review.',
    input: CentreProposal,
    async plan(ctx, fields) {
      const body = { ...fields, commandId: randomUUID() };
      // The real command ID is assigned from the approved plan. Validate using the same
      // rules as the manual centre form, with persistence disabled.
      await configureCentre(cell, ctx.tenant, ctx.onBehalfOf ?? ctx.principal, ctx.book, body, true);
      return {
        title: `Review ${fields.kind} centre ${fields.code}`,
        summary: `${fields.revision === 0 ? 'Create' : 'Amend'} ${fields.kind} centre ${fields.code} after approval.`,
        actions: [{ type: 'ext', module: 'centres', kind: 'configure', payload: fields }],
        sections: [{ title: 'Dimension master', kind: 'kv', rows: [
          ['Kind', fields.kind], ['Code', fields.code], ['Name', fields.name], ['Owner', fields.owner],
          ['Parent', fields.parent ?? 'None'], ['Effective from', fields.activeFrom], ['Effective to', fields.activeTo ?? 'Open'],
          ['Reason', fields.reason],
        ] }],
      };
    },
  };
}

export function centreExtension(cell: Cell): ExtensionHandler {
  return async (tx, ctx, action) => {
    if (action.kind !== 'configure') throw new Error('Unknown centre plan action');
    const fields = CentreProposal.parse(action.payload);
    const centre = await configureCentreInBook(cell, ctx.tenant, ctx.approvedBy ?? ctx.principal, ctx.book,
      { ...fields, commandId: ctx.planId }, { tx, state: ctx.state });
    return `Saved ${centre.kind} centre ${centre.code} (revision ${centre.revision})`;
  };
}
/** Called at the GL effect boundary, inside the same book lock as configuration and release. */
export async function validateCentrePosting(store:EventStore,tenant:string,book:string,date:string,lines:Line[],tx:TransactionSql,accounts:ReadonlyMap<string,Account>){
 const s=await centreState(store,tenant,book,tx),active=developmentProjection(await store.readStream(tenant,developmentStream(tenant,book),0,tx)).active;
 for(const[kind,key,aliases]of [['cost','costCentre',['costCenter','cost_centre']],['profit','profitCentre',['profitCenter','profit_centre']]] as const){
  const managed=active.has(kind==='cost'?'cost-centres':'profit-centres')||[...s.map.values()].some(c=>c.kind===kind);
  for(const line of lines){
   const required=accounts.get(line.accountId)?.requiredDims.includes(key)??false;
   if(aliases.some(a=>line.dimensions?.[a]))throw new IdentityError('centre_dimension_alias',`Use the canonical ${key} dimension`,422);
   const code=line.dimensions?.[key];
   if((required||code)&&!managed)throw new IdentityError('centre_component_not_installed',`Install and configure ${kind} centres before posting ${line.accountId} with required ${key}`,409);
   if(!code)continue;
   const centre=s.map.get(kind+':'+code);if(!centre)throw new IdentityError('centre_unknown',`Unknown ${kind} centre ${code}`,422);if(date<centre.activeFrom||centre.activeTo&&date>centre.activeTo)throw new IdentityError('centre_inactive',`${code} is not active on ${date}`,422);
  }
 }
}
export async function centreReport(cell:Cell,tenant:string,principal:string,book:string,kind:'cost'|'profit',period:{from:string;to:string}){
 CentreKind.parse(kind);z.object({from:IsoDate,to:IsoDate}).refine(x=>x.from<=x.to).parse(period);await cell.identity.authorize(tenant,principal,'read',{book});
 const snapshot=await cell.gl.transact(tenant,book,async b=>{const installed=await activeCentreComponents(cell,tenant,book,b.tx),release=installed.get(kind==='cost'?'cost-centres':'profit-centres');if(!release)throw new IdentityError('centre_component_not_installed','Centre component is not installed',409);return {state:b.state,centres:await centreState(cell.store,tenant,book,b.tx),release};});
 const input:CentreReportInput={lines:[]},details:{centre:string;journalId:string;date:string;accountId:string;income:string;expense:string;href:string}[]=[];const key=kind==='cost'?'costCentre':'profitCentre';
 for(const[journalId,j]of snapshot.state.journals){if(j.txnDate<period.from||j.txnDate>period.to||j.voucherType==='closing')continue;for(const line of j.lines){const nature=snapshot.state.accounts.get(line.accountId)?.nature;if(nature!=='expense'&&!(kind==='profit'&&nature==='income'))continue;const centre=line.dimensions?.[key]??null,income=nature==='income'?(-BigInt(line.amount)).toString():'0',expense=nature==='expense'?line.amount:'0';input.lines.push({centre,income,expense});details.push({centre:centre??'UNASSIGNED',journalId,date:j.txnDate,accountId:line.accountId,income,expense,href:`/journals?from=${period.from}&to=${period.to}&focus=${journalId}#j-${journalId}`});}}
 const oracle=centreReportOracle(input);if(!cell.codingExecutor)throw new IdentityError('coding_executor_unavailable','Component runtime unavailable',503);
 const actual=await cell.codingExecutor.execute({tenant,book,digest:snapshot.release.digest,entry:'component.cjs',input});if(canonical(actual.output)!==canonical(oracle))throw new IdentityError('component_runtime_mismatch','Generated report differs from the ledger oracle. No figures are released.',409);
 return {kind,period,...oracle,rows:oracle.rows.map(r=>{const c=snapshot.centres.map.get(kind+':'+r.centre);return {...r,name:r.centre==='UNASSIGNED'?'Unassigned':c?.name??`Historical unregistered centre: ${r.centre}`,owner:c?.owner??null,registered:!!c};}),details,ledgerSeq:snapshot.state.seq,masterVersion:snapshot.centres.events.length,release:snapshot.release,readAt:new Date().toISOString(),basis:'Posted ledger movements; unassigned amounts included; not a certified statement.'};
}
