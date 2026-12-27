import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {canonical,type Envelope,type EventData} from '@kuber/contracts';
import {IdentityError} from '@kuber/identity';
import {stepUpFresh} from '@kuber/auth';
import type {Cell} from '../cell.ts';
import type {TransactionSql} from 'postgres';
const hash=(value:unknown)=>createHash('sha256').update(canonical(value)).digest('hex');
const stream=(tenant:string)=>`${tenant}/instance-actions`;
export const InstanceProposal=z.strictObject({operation:z.enum(['start','stop','restart','exec']),service:z.string().regex(/^[a-z][a-z0-9_-]{0,79}$/),command:z.string().max(4000).nullable().default(null),reason:z.string().trim().min(3).max(1000)}).refine(x=>x.operation!=='exec'||!!x.command?.trim(),'A command is required for exec').refine(x=>x.operation==='exec'||x.command===null,'Only exec carries command text');
export async function authorizeInstance(cell:Cell,tenant:string,principal:string,tx?:TransactionSql){await cell.identity.authorize(tenant,principal,'instance.manage',{allBooks:true},tx);if(!cell.instanceOperators.some(x=>x.tenant===tenant&&x.principal===principal))throw new IdentityError('not_instance_operator','This account is not the approved instance operator',403);if(!cell.instanceClient)throw new IdentityError('instance_unavailable','Instance administration is not configured',503);}
/**
 * Development (administration mode) authority: the System Owner works on the system through the Q-Kuber assistant
 * (instance.manage, every book); anyone else needs the workspace's settings authority in the book. Tenant coding tools
 * check code.manage per call on top of this.
 */
export const isSystemOwner=(principal:string)=>principal.split(':')[0]==='system_owner';
export async function authorizeDevelopment(cell:Cell,tenant:string,principal:string,book:string,tx?:TransactionSql){
 if(isSystemOwner(principal))return cell.identity.authorize(tenant,principal,'instance.manage',{allBooks:true},tx);
 return cell.identity.authorize(tenant,principal,'settings.manage',{book},tx);
}
function project(events:Envelope[]){const items=new Map<string,any>();for(const e of events){if(e.type==='InstanceActionProposed'){const d=e.data as EventData<'InstanceActionProposed'>;items.set(d.requestId,{...d,status:'awaiting_approval'});}if(e.type==='InstanceActionDecided'){const d=e.data as EventData<'InstanceActionDecided'>,r=items.get(d.requestId);if(r)items.set(d.requestId,{...r,status:d.approve?'approved':'denied',decidedBy:d.decidedBy});}}return [...items.values()];}
export async function instanceInventory(cell:Cell,tenant:string,principal:string){await authorizeInstance(cell,tenant,principal);return cell.instanceClient!.inventory(tenant,principal);}
export async function prepareInstanceAction(cell:Cell,tenant:string,principal:string,input:unknown){
 const body=InstanceProposal.parse(input);await authorizeInstance(cell,tenant,principal);const inventory=await cell.instanceClient!.inventory(tenant,principal),target=inventory.services.find((x:any)=>x.service===body.service);if(!target)throw new IdentityError('service_not_found','Service does not belong to this instance',404);if(body.operation==='exec'&&body.service==='instance-admin')throw new IdentityError('control_boundary_protected','The controller cannot execute commands against itself',403);if((target.refusedOperations??[]).includes(body.operation))throw new IdentityError('protected_service',`${body.service} holds the audit trail or its ledger: it cannot be ${body.operation==='exec'?'entered':'stopped'} from Q-Kuber`,403);
 const data={requestId:randomUUID(),...body,containerId:target.id,requestedBy:principal,expiresAt:new Date(Date.now()+15*60000).toISOString()},planHash=hash(data);
 await cell.store.tenantTx(tenant,async tx=>{await tx`SELECT pg_advisory_xact_lock(hashtextextended(${'identity:'+tenant},0))`;await authorizeInstance(cell,tenant,principal,tx);const events=await cell.store.readStream(tenant,stream(tenant),0,tx);await cell.store.append('agent',tenant,{streamId:stream(tenant),expected:events.length,events:[{type:'InstanceActionProposed',data:{...data,planHash}}]},{principal},tx);});
 return {...data,planHash,status:'awaiting_approval',requiresPasskey:true};
}
export async function decideInstanceAction(cell:Cell,tenant:string,principal:string,requestId:string,planHash:string,approve:boolean,stepUpAt?:number){
 await authorizeInstance(cell,tenant,principal);if(approve&&!stepUpFresh({principal,su:stepUpAt}))throw new IdentityError('step_up_required','Confirm with your passkey before approving instance control',403);
 const decision=await cell.store.tenantTx(tenant,async tx=>{
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${'identity:'+tenant},0))`;await authorizeInstance(cell,tenant,principal,tx);await tx`SELECT pg_advisory_xact_lock(hashtextextended(${stream(tenant)},0))`;
  const events=await cell.store.readStream(tenant,stream(tenant),0,tx),request=project(events).find(r=>r.requestId===requestId);if(!request)throw new IdentityError('instance_request_missing','Instance request not found',404);if(request.planHash!==planHash)throw new IdentityError('instance_plan_changed','Review the exact current plan',409);if(new Date(request.expiresAt).getTime()<Date.now()&&request.status==='awaiting_approval')throw new IdentityError('instance_plan_expired','Prepare a new plan; this one expired',409);
  const status=approve?'approved':'denied';if(request.status!=='awaiting_approval'&&request.status!==status)throw new IdentityError('instance_already_decided','Instance request already decided',409);if(request.status==='awaiting_approval')await cell.store.append('agent',tenant,{streamId:stream(tenant),expected:events.length,events:[{type:'InstanceActionDecided',data:{requestId,planHash,approve,decidedBy:principal,confirmation:approve?'passkey-step-up':'denial'}}]},{principal},tx);return {...request,status,decidedBy:request.decidedBy??principal};
 });
 if(!approve)return decision;
 await authorizeInstance(cell,tenant,decision.decidedBy);const inventory=await cell.instanceClient!.inventory(tenant,decision.decidedBy),current=inventory.services.find((x:any)=>x.service===decision.service);if(current?.id!==decision.containerId)throw new IdentityError('instance_target_changed','The container was replaced. Review a fresh plan.',409);
 return cell.instanceClient!.execute({id:hash({tenant,requestId}),tenant,principal:decision.decidedBy,requestId,planHash,operation:decision.operation,service:decision.service,containerId:decision.containerId,command:decision.command});
}
export async function instanceStatus(cell:Cell,tenant:string,principal:string){await authorizeInstance(cell,tenant,principal);const inventory=await instanceInventory(cell,tenant,principal),requests=project(await cell.store.readStream(tenant,stream(tenant)));for(const r of requests)if(r.status==='approved')try{r.receipt=await cell.instanceClient!.inspect(tenant,r.decidedBy,hash({tenant,requestId:r.requestId}));}catch(e){r.receiptError=(e as Error).message;}return {inventory,requests:requests.slice(-50).reverse()};}
