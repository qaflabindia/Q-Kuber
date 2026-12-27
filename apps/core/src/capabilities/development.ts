import {baselineCentreComponents,type ActiveCentreComponent} from './baseline.ts';
import {canonical} from "@kuber/contracts";
/** Q-Kuber owns discovery, local coding jobs, reviewed artifact release and rollback. */
import {createHash,randomUUID} from 'node:crypto';
import type {TransactionSql} from 'postgres';
import {IdentityError} from '@kuber/identity';
import type {Envelope,EventData} from '@kuber/contracts';
import type {Cell} from '../cell.ts';
import {capabilityCommand,type CentreCapability} from './intent.ts';
import {codingJobId,type CodingJob} from './executor.ts';
import {centreCodingProfile} from './centre-profile.ts';
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
export const developmentStream=(tenant:string,book:string)=>`${tenant}/capability-development/${book}`;
export const componentContract=(id:CentreCapability)=>({version:'1.1.0',id,title:id==='cost-centres'?'Cost centres':'Profit centres',objective:id==='cost-centres'?'Manage responsibility for costs and compare actual costs by centre.':'Manage responsibility for revenue and costs and report profit by centre.',scope:['Book-scoped centre master with code, name, dates, owner and parent','Validated centre selection in posting and agent workflows','Dated centre reporting with unassigned totals and ledger drill'],acceptance:['Reject duplicate codes, invalid parents and cycles','Reject unknown or inactive centres on new postings; preserve historical entries','Reconcile centre totals plus unassigned to the dated ledger using exact integers','Enforce current roles and posting periods through UI and agent','Prove persistent release, replay and rollback'],stages:['specification','local_coding','independent_tests','git_commit','staging','release_approval','configuration'],sourceSubmissionAllowed:false,financialAuthorityGranted:false,releaseApprovalRequired:true});
type Requested=EventData<'CapabilityDevelopmentRequested'>;
export interface DevelopmentRequest extends Requested {status:string;decidedBy?:string;blocker?:string;job?:CodingJob;digest?:string;commit?:string}
export function developmentProjection(events:Envelope[]){
 const requests=new Map<string,DevelopmentRequest>(),active=new Map<CentreCapability,ActiveCentreComponent>();
 for(const event of events){
  if(event.type==='CapabilityDevelopmentRequested'){const d=event.data as Requested;requests.set(d.requestId,{...d,status:'awaiting_approval'});}
  if(event.type==='CapabilityDevelopmentDecided'){const d=event.data as EventData<'CapabilityDevelopmentDecided'>,r=requests.get(d.requestId);if(r)requests.set(d.requestId,{...r,status:d.approve?'approved':'denied',decidedBy:d.decidedBy});}
  if(event.type==='CapabilityComponentReleased'){const d=event.data as EventData<'CapabilityComponentReleased'>;for(const [id,r]of requests)if(r.capabilityId===d.capabilityId&&r.status==='active')requests.set(id,{...r,status:'superseded'});active.set(d.capabilityId,d);const r=requests.get(d.requestId);if(r)requests.set(d.requestId,{...r,status:'active',digest:d.digest,commit:d.commit});}
  if(event.type==='CapabilityComponentRolledBack'){const d=event.data as EventData<'CapabilityComponentRolledBack'>;if(d.restoredDigest){const prior=events.filter(e=>e.type==='CapabilityComponentReleased').map(e=>e.data as EventData<'CapabilityComponentReleased'>).find(r=>r.digest===d.restoredDigest);if(prior){active.set(d.capabilityId,prior);const old=requests.get(prior.requestId);if(old)requests.set(prior.requestId,{...old,status:"active"});}else if(d.restoredCommit&&d.restoredContractHash&&d.restoredRequestId)active.set(d.capabilityId,{requestId:d.restoredRequestId,digest:d.restoredDigest,commit:d.restoredCommit,contractHash:d.restoredContractHash,baseline:true});}else active.delete(d.capabilityId);const r=requests.get(d.requestId);if(r)requests.set(d.requestId,{...r,status:'rolled_back'});}
 }
 return {requests:[...requests.values()],active};
}
async function authorize(cell:Cell,tenant:string,principal:string,book:string,tx?:TransactionSql){const m=await cell.identity.authorize(tenant,principal,'self',{book},tx);await cell.identity.authorize(tenant,principal,m.role==='admin'||m.role==='superuser'?'settings.manage':'copilot',{book},tx);return m;}
export async function activeCentreComponents(cell:Cell,tenant:string,book:string,tx?:TransactionSql){const defaults=cell.baselineComponents?baselineCentreComponents(tenant,book):new Map<CentreCapability,ActiveCentreComponent>();for(const [id,release]of developmentProjection(await cell.store.readStream(tenant,developmentStream(tenant,book),0,tx)).active)defaults.set(id,release);return defaults;}
export async function developmentStatus(cell:Cell,tenant:string,principal:string,book:string){
 await authorize(cell,tenant,principal,book);const state=developmentProjection(await cell.store.readStream(tenant,developmentStream(tenant,book)));
 let health:any=null;try{health=await cell.codingExecutor?.health();}catch{}
 const ready=health?.status==='ok';
 const requests=await Promise.all(state.requests.map(async r=>{if(['approved','coding','queued','validated','failed'].includes(r.status)){try{const job=await cell.codingExecutor?.job(codingJobId(tenant,book,r.requestId));if(job)return {...r,status:job.state,job};}catch{}return {...r,status:'approved_blocked',blocker:ready?'execution_not_submitted':'coding_dependency_unavailable'};}return r;}));
 return {owner:'Q-Kuber',executor:{ready,blocker:ready?null:'coding_dependency_unavailable',sourceSubmissionAllowed:false,model:health?.model,stack:health?.stack,tools:health?.tools},requests,active:Object.fromEntries(await activeCentreComponents(cell,tenant,book))};
}
export async function submitDevelopment(cell:Cell,tenant:string,principal:string,book:string,requestId:string){
 await cell.identity.authorize(tenant,principal,'settings.manage',{book});const r=developmentProjection(await cell.store.readStream(tenant,developmentStream(tenant,book))).requests.find(r=>r.requestId===requestId);
 if(!r||!['approved','active'].includes(r.status))throw new IdentityError('development_not_approved','Development is not approved',409);
 if(!cell.codingExecutor)throw new IdentityError('coding_executor_unavailable','The Docker coding executor is not configured',503);
 let existing:CodingJob|undefined;try{existing=await cell.codingExecutor.job(codingJobId(tenant,book,requestId));}catch{}
 if(existing){if(existing.state!=='failed')return existing;return cell.codingExecutor.retry(codingJobId(tenant,book,requestId),{tenant,book,requestId,contractHash:r.contractHash,expectedAttempts:existing.attempts??0});}
 const profile=centreCodingProfile(r.capabilityId,r.contract,r.requestId),installed=await activeCentreComponents(cell,tenant,book),peer=installed.get(r.capabilityId==='cost-centres'?'profit-centres':'cost-centres');
 if(peer){if(peer.baseline)await cell.codingExecutor.execute({tenant,book,digest:peer.digest,entry:'component.cjs',input:{lines:[]}});const prior=await cell.codingExecutor.artifact(peer.digest);if(prior.files['component.cjs'])profile.files['component.cjs']=prior.files['component.cjs'];}
 return cell.codingExecutor.submit({id:codingJobId(tenant,book,requestId),requestId,tenant,book,contractHash:r.contractHash,outcome:JSON.parse(r.contract).objective,...profile});
}
export async function releaseDevelopment(cell:Cell,who:{tenant:string;principal:string;book:string},requestId:string,digest:string){
 const {tenant,principal,book}=who;await cell.identity.authorize(tenant,principal,'settings.manage',{book});
 const state=developmentProjection(await cell.store.readStream(tenant,developmentStream(tenant,book))),r=state.requests.find(r=>r.requestId===requestId);
 if(!r||!['approved','active'].includes(r.status))throw new IdentityError('development_not_approved','This development request is not approved',409);
 if(!cell.codingExecutor)throw new IdentityError('coding_executor_unavailable','Coding executor unavailable',503);
 const job=await cell.codingExecutor.job(codingJobId(tenant,book,requestId));if(job.state!=='validated'||job.artifact?.digest!==digest)throw new IdentityError('candidate_not_validated','Review the validated artifact before release',409);
 const artifact=await cell.codingExecutor.artifact(digest);if(artifact.tenant!==tenant||artifact.book!==book||artifact.requestId!==requestId||artifact.contractHash!==r.contractHash)throw new IdentityError('artifact_scope_mismatch','The artifact does not match this approved request',409);
 const previous=await activeCentreComponents(cell,tenant,book);const baseline=previous.get(r.capabilityId);if(baseline?.baseline)await cell.codingExecutor.execute({tenant,book,digest:baseline.digest,entry:"component.cjs",input:{lines:[]}});
 // Financial oracle is independent of generated code. Exercise the immutable artifact again at release.
 const profile=centreCodingProfile(r.capabilityId,r.contract,r.requestId+":"+digest+":release");for(const c of profile.cases){const result=await cell.codingExecutor.execute({tenant,book,digest,entry:profile.entry,input:c.input});if(canonical(result.output)!==canonical(c.output))throw new IdentityError('finance_acceptance_failed','Component rejected by independent finance validation',409);}
 await cell.gl.transact(tenant,book,async b=>{
  await b.tx`SELECT pg_advisory_xact_lock(hashtextextended(${'identity:'+tenant},0))`;await cell.identity.authorize(tenant,principal,'settings.manage',{book},b.tx);
  const events=await cell.store.readStream(tenant,developmentStream(tenant,book),0,b.tx),fresh=developmentProjection(events),request=fresh.requests.find(x=>x.requestId===requestId);
  if(!request||!['approved','active'].includes(request.status))throw new IdentityError('development_authority_changed','Request approval changed',409);
  if(fresh.active.get(r.capabilityId)?.digest===digest)return;
  await cell.store.append('agent',tenant,{streamId:developmentStream(tenant,book),expected:events.length,events:[{type:'CapabilityComponentReleased',data:{previousDigest:(await activeCentreComponents(cell,tenant,book,b.tx)).get(r.capabilityId)?.digest??null,requestId,bookId:book,capabilityId:r.capabilityId,digest,commit:artifact.commit,contractHash:r.contractHash,releasedBy:principal}}]},{principal},b.tx);
 });return {status:'active',digest,commit:artifact.commit};
}
export async function rollbackDevelopment(cell:Cell,who:{tenant:string;principal:string;book:string},requestId:string,digest:string){
 const{tenant,principal,book}=who;return cell.gl.transact(tenant,book,async b=>{
  await b.tx`SELECT pg_advisory_xact_lock(hashtextextended(${'identity:'+tenant},0))`;await cell.identity.authorize(tenant,principal,'settings.manage',{book},b.tx);
  const events=await cell.store.readStream(tenant,developmentStream(tenant,book),0,b.tx),s=developmentProjection(events),r=s.requests.find(x=>x.requestId===requestId);if(!r||s.active.get(r.capabilityId)?.digest!==digest)throw new IdentityError('stale_release','The active release changed; review it again',409);
  const current=events.filter(e=>e.type==='CapabilityComponentReleased').map(e=>e.data as EventData<'CapabilityComponentReleased'>).find(x=>x.digest===digest),prior=current?.previousDigest?events.filter(e=>e.type==='CapabilityComponentReleased').map(e=>e.data as EventData<'CapabilityComponentReleased'>).find(x=>x.digest===current.previousDigest):undefined;
  const previousDigest=current?.previousDigest??null;const restored=previousDigest?await cell.codingExecutor?.artifact(previousDigest):null;
  await cell.store.append('agent',tenant,{streamId:developmentStream(tenant,book),expected:events.length,events:[{type:'CapabilityComponentRolledBack',data:{requestId,bookId:book,capabilityId:r.capabilityId,digest,restoredDigest:previousDigest,restoredCommit:restored?.commit??null,restoredContractHash:restored?.contractHash??null,restoredRequestId:restored?.requestId??null,reason:'Administrator requested release rollback',rolledBackBy:principal}}]},{principal},b.tx);
  return {status:'rolled_back',restoredDigest:previousDigest};
 });
}
export async function capabilityReply(cell:Cell,who:{tenant:string;principal:string;book:string},text:string):Promise<{reply:string;suggestions:string[]}|null>{
 const cmd=capabilityCommand(text);if(!cmd)return null;const{tenant,principal,book}=who,member=await authorize(cell,tenant,principal,book),canApprove=member.role==='admin'||member.role==='superuser';
 if(cmd.action==='release'){const r=await releaseDevelopment(cell,who,cmd.requestId,cmd.digest);return {reply:`Component released from verified Git commit ${r.commit}. Centre configuration is now available in the Centres page. No journal was posted.`,suggestions:['Show Q-Kuber development requests']};}
 if(cmd.action==='rollback'){await rollbackDevelopment(cell,who,cmd.requestId,cmd.digest);return {reply:'Component release rolled back. Centre history and posted journals are retained.',suggestions:['Show Q-Kuber development requests']};}
 if(cmd.action==='existing')return {reply:'Allocation plans split balances and attach dimensions. Managed cost and profit centres add valid codes, dated selection, ownership and reconciled reports. Configure installed components from the Centres page.',suggestions:['Introduce cost centres','Introduce profit centres']};
 if(cmd.action==='discover'){
  const active=await activeCentreComponents(cell,tenant,book),missing=cmd.capabilities.filter(id=>!active.has(id));
  if(!missing.length&&/\b(create|configure|change|update|set|show|report|expenses?|income|profitability|analyse|analyze)\b/i.test(text))return null;
  return {reply:missing.length?`${missing.map(id=>componentContract(id).title).join(' and ')} require installation. Choose current allocation features or prepare a development specification. ${canApprove?'You can approve local coding, review its tested Git artifact, and release it.':'An administrator must approve and release development.'}`:'The requested centre components are installed. Use the Centres page to configure centres or request a dated centre report.',suggestions:missing.length?['Show current allocation feature',...missing.map(id=>`Prepare Q-Kuber component ${id}`)]:['Show Q-Kuber development requests']};
 }
 if(cmd.action==='status'){const s=await developmentStatus(cell,tenant,principal,book);return {reply:s.requests.length?s.requests.map(r=>`${r.title}: ${r.status}${r.job?.error?` — ${r.job.error}`:''}.`).join('\n'):'No component requests for this book.',suggestions:s.requests.flatMap(r=>r.status==='awaiting_approval'&&canApprove?[`Approve Q-Kuber development ${r.requestId} ${r.contractHash}`,`Deny Q-Kuber development ${r.requestId} ${r.contractHash}`]:['failed','approved_blocked'].includes(r.status)&&canApprove?[`Approve Q-Kuber development ${r.requestId} ${r.contractHash}`]:r.status==='validated'&&canApprove?[`Release Q-Kuber component ${r.requestId} ${r.job!.artifact!.digest}`]:r.status==='active'&&canApprove?[`Rollback Q-Kuber component ${r.requestId} ${r.digest}`]:[])};}
 const result=await cell.store.tenantTx(tenant,async tx=>{
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${'identity:'+tenant},0))`;await authorize(cell,tenant,principal,book,tx);await tx`SELECT pg_advisory_xact_lock(hashtextextended(${developmentStream(tenant,book)},0))`;
  const events=await cell.store.readStream(tenant,developmentStream(tenant,book),0,tx),requests=developmentProjection(events).requests;
  if(cmd.action==='prepare'){const contract=JSON.stringify(componentContract(cmd.capability)),contractHash=hash(contract);let r=requests.find(r=>r.capabilityId===cmd.capability&&r.contractHash===contractHash&&!['denied','rolled_back'].includes(r.status));if(!r){r={requestId:randomUUID(),bookId:book,capabilityId:cmd.capability,title:componentContract(cmd.capability).title,contract,contractHash,requestedBy:principal,status:'awaiting_approval'};const{status,...data}=r;await cell.store.append('agent',tenant,{streamId:developmentStream(tenant,book),expected:events.length,events:[{type:'CapabilityDevelopmentRequested',data}]},{principal},tx);}return {r,prepare:true};}
  await cell.identity.authorize(tenant,principal,'settings.manage',{book},tx);const r=requests.find(r=>r.requestId===cmd.requestId);if(!r)throw new IdentityError('development_not_found','Request not found in this book',404);if(r.contractHash!==cmd.digest)throw new IdentityError('stale_development_contract','Review the pinned specification',409);const status=cmd.approve?'approved':'denied';if(r.status!=='awaiting_approval'&&r.status!==status&&!(cmd.approve&&r.status==='active'))throw new IdentityError('development_already_decided','Request already decided',409);if(r.status==='awaiting_approval')await cell.store.append('agent',tenant,{streamId:developmentStream(tenant,book),expected:events.length,events:[{type:'CapabilityDevelopmentDecided',data:{requestId:r.requestId,bookId:book,contractHash:r.contractHash,approve:cmd.approve,decidedBy:principal}}]},{principal},tx);return {r:{...r,status},prepare:false};
 });
 if(result.prepare){const r=result.r;return {reply:`${r.title}: ${r.status}. The specification covers centre master data, dated postings, reporting, ledger reconciliation and rollback. Local coding receives no cloud keys or financial authority. Review specification ${r.contractHash} before approving.`,suggestions:r.status==='awaiting_approval'&&canApprove?[`Approve Q-Kuber development ${r.requestId} ${r.contractHash}`,`Deny Q-Kuber development ${r.requestId} ${r.contractHash}`]:['Show Q-Kuber development requests']};}
 if(result.r.status==='denied')return {reply:'Development denied. No coding or configuration will run.',suggestions:['Show Q-Kuber development requests']};
 try{const job=await submitDevelopment(cell,tenant,principal,book,result.r.requestId);return {reply:`Development approved and submitted to Q-Kuber's Docker-local coding runtime. Job ${job.id}: ${job.state}. Review the independently tested artifact before release.`,suggestions:['Show Q-Kuber development requests']};}catch(e){return {reply:`Approval retained. Coding submission needs attention: ${(e as Error).message}. The same request can be retried without duplicating the change.`,suggestions:['Show Q-Kuber development requests']};}
}
