import {it,expect} from 'vitest';
import {submitDevelopment,componentContract} from '../apps/core/src/capabilities/development.ts';
import {MemoryBus} from '../packages/bus/src/index.ts';

function fixture(existing?:any){
 const events=[{type:'CapabilityDevelopmentRequested',data:{requestId:'request',capabilityId:'cost-centres',contract:JSON.stringify(componentContract('cost-centres')),contractHash:'approved-hash'}},{type:'CapabilityDevelopmentDecided',data:{requestId:'request',approve:true}}];
 const artifacts=new Map<string,any>();
 const cell:any={baselineComponents:true,identity:{authorize:async()=>({role:'admin'})},store:{readStream:async()=>events},codingExecutor:{job:async()=>{if(existing)return existing;throw Error('404');},execute:async(b:any)=>{artifacts.set(b.digest,{files:{'component.cjs':'bundled peer source'}});return {output:{},digest:b.digest};},artifact:async(digest:string)=>{if(!artifacts.has(digest))throw Error('404');return artifacts.get(digest);},submit:async(b:any)=>({id:b.id,state:'queued',source:b.files['component.cjs']}),retry:async(id:string,b:any)=>({id,state:'queued',retry:b})}};
 return cell;
}
it('stages a bundled peer before retrieving source on first submission',async()=>{
 const result:any=await submitDevelopment(fixture(),'tenant','admin','book','request');
 expect(result.state).toBe('queued');expect(result.source).toBe('bundled peer source');
});
it('retries a failed attempt against its approved identity without rebuilding its source',async()=>{
 const result:any=await submitDevelopment(fixture({id:'job',state:'failed',attempts:2,error:'local_model_http_503'}),'tenant','admin','book','request');
 expect(result.state).toBe('queued');expect(result.retry).toEqual({tenant:'tenant',book:'book',requestId:'request',contractHash:'approved-hash',expectedAttempts:2});
});
it('returns a validated job without executing or resubmitting',async()=>{
 const job={id:'job',state:'validated'};expect(await submitDevelopment(fixture(job),'tenant','admin','book','request')).toBe(job);
});
it('recovers a transient dead-letter persistence failure without rerunning successful consumers',async()=>{
 let writes=0,failed=0,successful=0;
 const bus=new MemoryBus(0,1,async()=>{if(++writes===1)throw Error('storage unavailable');});
 await bus.subscribe({name:'bad',filter:['event'],handler:async()=>{failed++;throw Error('handler');}});
 await bus.subscribe({name:'good',filter:['event'],handler:async()=>{successful++;}});
 const env:any={eventId:'event',meta:{tenantId:'tenant'}};
 await bus.publish('event',env);await bus.idle();await bus.publish('event',env);await bus.idle();
 expect(writes).toBe(2);expect(failed).toBe(1);expect(successful).toBe(1);expect(bus.deadLetters).toHaveLength(1);await bus.close();
});
it('bounds storage retries and keeps exhausted persistence recoverable on republish',async()=>{
 let writes=0,healthy=false,deliveries=0;
 const bus=new MemoryBus(0,1,async()=>{writes++;if(!healthy)throw Error('offline');});
 await bus.subscribe({name:'bad',filter:['event'],handler:async()=>{deliveries++;throw Error('handler');}});
 const env:any={eventId:'event',meta:{tenantId:'tenant'}};
 await bus.publish('event',env);await bus.idle();const exhausted=writes;expect(exhausted).toBeGreaterThan(1);expect(exhausted).toBeLessThanOrEqual(4);
 healthy=true;await bus.publish('event',env);await bus.idle();expect(writes).toBe(exhausted+1);expect(deliveries).toBe(1);expect(bus.deadLetters).toHaveLength(1);await bus.close();
});

it('executor retries only the approved failed attempt and preserves its history',async()=>{
 const runtime=await import('../services/coding/common.mjs');
 expect(typeof runtime.retryJob).toBe('function');
 const original={id:'job',tenant:'tenant',book:'book',requestId:'request',contractHash:'approved',state:'failed',attempts:1,files:{'component.cjs':'original'},events:[{stage:'terminal',exitCode:0}],modelCalls:1,error:'local_model_http_503',startedAt:'start',finishedAt:'finish'};
 const approval={tenant:'tenant',book:'book',requestId:'request',contractHash:'approved',expectedAttempts:1};
 expect(()=>runtime.retryJob(original,{...approval,contractHash:'changed'})).toThrow('retry_conflict');
 expect(()=>runtime.retryJob(original,{...approval,tenant:'other'})).toThrow('retry_conflict');
 const next=runtime.retryJob(original,approval);
 expect(next).toMatchObject({state:'queued',attempts:1,files:{'component.cjs':'original'},events:[],modelCalls:0,attemptHistory:[{attempt:1,state:'failed',error:'local_model_http_503',events:[{stage:'terminal',exitCode:0}],modelCalls:1,startedAt:'start',finishedAt:'finish'}]});
 expect(next.error).toBeUndefined();expect(original.state).toBe('failed');
 expect(runtime.retryJob(next,approval)).toBe(next);
 expect(()=>runtime.retryJob({...original,attempts:2},approval)).toThrow('retry_conflict');
 const validated={...original,state:'validated'};expect(runtime.retryJob(validated,approval)).toBe(validated);
 expect(()=>runtime.retryJob({...original,cancelled:true},approval)).toThrow('retry_cancelled');
});

it('offers the approved retry path when development status reports a failed attempt',async()=>{
 const cell=fixture({id:'job',state:'failed',attempts:1,error:'local_model_http_503'});
 cell.codingExecutor.health=async()=>({status:'ok',model:'offline-fixture'});
 const {capabilityReply}=await import('../apps/core/src/capabilities/development.ts');
 const result=await capabilityReply(cell,{tenant:'tenant',principal:'admin',book:'book'},'Show Q-Kuber development requests');
 expect(result?.suggestions).toContain('Approve Q-Kuber development request approved-hash');
});

it('offers submission recovery when approved development has no executor job',async()=>{
 const cell=fixture();cell.codingExecutor.health=async()=>({status:'ok',model:'offline-fixture'});
 const {capabilityReply}=await import('../apps/core/src/capabilities/development.ts');
 const result=await capabilityReply(cell,{tenant:'tenant',principal:'admin',book:'book'},'Show Q-Kuber development requests');
 expect(result?.suggestions).toContain('Approve Q-Kuber development request approved-hash');
});
