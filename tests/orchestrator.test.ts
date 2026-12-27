import {laneFilter} from '../packages/bus/src/nats.ts';
import {beforeAll,afterAll,afterEach,it,expect,vi} from 'vitest';
import postgres from 'postgres';
import {randomUUID} from 'node:crypto';
import {Copilot,createGovernance,buildServer,type Cell,type CopilotReply} from '@kuber/core';
import {Orchestrator,ProgressTracker,settleReason} from '../apps/core/src/orchestrator/index.ts';
import type {CopilotProgress} from '../apps/core/src/copilot/index.ts';
import {startCell,enrol,signedInject,CORE_AUTH_SECRET} from './helpers.ts';
const tenant='orchestrator-one',other='orchestrator-two',owner='owner:queue',peer='owner:peer';
let cell:Cell,stop:()=>Promise<void>,cleanup:ReturnType<typeof postgres>;
const reply:CopilotReply={reply:'Verified result',cards:[],trace:[],engine:'fixture',answeredFrom:[],outcome:'answered',turnId:randomUUID()};
const input=(project='default',start=true)=>({requestId:randomUUID(),goal:'Complete and verify the requested work',project,start,mode:'auto' as const});
const queue=()=>new Orchestrator(cell,async()=>reply);
beforeAll(async()=>{
 const started=await startCell({value:'2026-11-02'});({cell,stop}=started);
 cleanup=postgres(started.db.ownerUrl,{max:1,onnotice:()=>undefined});
 for(const t of [tenant,other]){await enrol(cell,t,[owner,peer]);await cell.gl.openBook(t,'main','queue-test','freelancer',owner);}
});
afterEach(async()=>{await cleanup`TRUNCATE agent.orchestrator_tasks`;});
afterAll(async()=>{await cleanup?.end();await stop?.();});

it('deduplicates simultaneous submissions and seals task content at rest',async()=>{
 const orchestrator=queue(),request=input();
 const results=await Promise.all(Array.from({length:12},()=>orchestrator.create(tenant,owner,'main',request)));
 expect(new Set(results.map(task=>task.id)).size).toBe(1);
 const [row]=await cell.store.tenantTx(tenant,tx=>tx`SELECT payload FROM agent.orchestrator_tasks`);
 expect(row!.payload).toMatch(/^kb1\./);expect(row!.payload).not.toContain(request.goal);
 await expect(orchestrator.create(tenant,owner,'main',{...request,goal:'Different goal'})).rejects.toMatchObject({statusCode:409});
});
it('keeps users and tenants isolated and leaves unstarted tasks off the work queue',async()=>{
 const orchestrator=queue();await orchestrator.create(tenant,owner,'main',input('later',false));
 expect(await orchestrator.claim()).toBeNull();
 expect((await orchestrator.list(tenant,owner,'main'))[0]!.status).toBe('not_started');
 expect(await orchestrator.list(tenant,peer,'main')).toEqual([]);
 expect(await orchestrator.list(other,owner,'main')).toEqual([]);
});
it('claims distinct jobs concurrently while enforcing principal and tenant limits',async()=>{
 const orchestrator=queue();
 for(const actor of [owner,peer])for(let index=0;index<4;index++)await orchestrator.create(tenant,actor,'main',input(actor.replace(':','-')+index));
 const concurrent=await Promise.all(Array.from({length:8},()=>orchestrator.claim()));
 const claimed=concurrent.filter(task=>task!==null);
 for(;;){const task=await orchestrator.claim();if(!task)break;claimed.push(task);}
 expect(claimed).toHaveLength(4);
 expect(new Set(claimed.map(task=>task.row.task_id)).size).toBe(4);
 expect(claimed.filter(task=>task.row.principal===owner)).toHaveLength(2);
 expect(claimed.filter(task=>task.row.principal===peer)).toHaveLength(2);
});
it('serializes the same project and fences a stale worker after lease loss',async()=>{
 const orchestrator=queue();
 const first=await orchestrator.create(tenant,owner,'main',input('same'));
 await orchestrator.create(tenant,owner,'main',input('same'));
 const claimed=await orchestrator.claim();expect(claimed!.row.task_id).toBe(first.id);
 expect(await orchestrator.claim()).toBeNull();
 await cell.store.systemTx(tx=>tx`UPDATE agent.orchestrator_tasks SET lease_until=now()-interval '1 second' WHERE task_id=${first.id}`);
 expect(await orchestrator.claim()).toBeNull();
 expect((await orchestrator.list(tenant,owner,'main')).find(task=>task.id===first.id)!.status).toBe('blocked');
 expect(await orchestrator.finish(claimed!,reply)).toBe(false);
 await orchestrator.decide(tenant,owner,'main',first.id,'retry');
 const retry=await orchestrator.claim();expect(retry!.row.run_token).not.toBe(claimed!.row.run_token);
 expect(await orchestrator.finish(claimed!,reply)).toBe(false);
 expect(await orchestrator.finish(retry!,reply)).toBe(true);
 expect((await orchestrator.list(tenant,owner,'main')).find(task=>task.id===first.id)!.attempts).toBe(2);
});
it('bounds a concurrent request flood without losing accepted requests',async()=>{
 const orchestrator=queue();
 const results=await Promise.allSettled(Array.from({length:108},(_,index)=>orchestrator.create(tenant,owner,'main',input('pending-'+index,false))));
 expect(results.filter(result=>result.status==='fulfilled')).toHaveLength(100);
 for(const result of results)if(result.status==='rejected')expect(result.reason.statusCode).toBe(429);
 expect(await orchestrator.list(tenant,owner,'main')).toHaveLength(100);
},30000);
it('a fresh worker resumes durable queued work without a browser or a new notification',async()=>{
 const task=await queue().create(tenant,owner,'main',input('restart'));
 let executions=0;
 const worker=new Orchestrator(cell,async()=>{executions++;return reply;});
 await worker.start();
 try{
  let status='queued';
  for(let attempt=0;attempt<100&&status!=='completed';attempt++){
   await new Promise(resolve=>setTimeout(resolve,20));
   status=(await worker.list(tenant,owner,'main')).find(row=>row.id===task.id)!.status;
  }
  expect(status).toBe('completed');expect(executions).toBe(1);
 }finally{worker.stop();}
});

it('chat submissions asked for the background enter the same durable queue and return an accepted task immediately',async()=>{
 const worker=queue();
 const app=buildServer(cell,{orchestrator:worker,auth:{secret:CORE_AUTH_SECRET}});
 const send=signedInject(app),requestId=randomUUID();
 try{
  const ask=()=>send({tenant,principal:owner,method:'POST',url:`/v1/tenants/${tenant}/books/main/copilot`,payload:{requestId,text:'Inspect the available runtime in the background',mode:'administration'}});
  const [first,repeated]=await Promise.all([ask(),ask()]);
  expect(first.statusCode).toBe(202);expect(repeated.statusCode).toBe(202);
  expect(first.json().outcome).toBe('queued');expect(first.json().task.id).toBe(repeated.json().task.id);
  const response=await send({tenant,principal:owner,method:'GET',url:`/v1/tenants/${tenant}/books/main/orchestrator`});
  expect(response.json().tasks).toHaveLength(1);expect(response.json().tasks[0].status).toBe('queued');
  expect((await send({tenant,principal:peer,method:'GET',url:`/v1/tenants/${tenant}/books/main/orchestrator`})).json().tasks).toEqual([]);
 }finally{await app.close();worker.stop();}
});

it('runs multiple user projects in parallel through the always-on worker pool',async()=>{
 let active=0,peak=0,finished=0;
 const worker=new Orchestrator(cell,async()=>{active++;peak=Math.max(peak,active);await new Promise(resolve=>setTimeout(resolve,150));active--;finished++;return reply;},4);
 for(const actor of [owner,peer])for(let index=0;index<3;index++)await worker.create(tenant,actor,'main',input(actor.replace(':','-')+'-parallel-'+index));
 await worker.start();
 try{
  for(let attempt=0;attempt<200&&finished<6;attempt++)await new Promise(resolve=>setTimeout(resolve,25));
  expect(finished).toBe(6);expect(peak).toBeGreaterThan(1);expect(peak).toBeLessThanOrEqual(4);
 }finally{worker.stop();}
});

it('does not treat a general-agent partial answer as completion without confirmation',async()=>{
 const worker=queue();const task=await worker.create(tenant,owner,'main',input('completion'));
 const claimed=await worker.claim();
 await worker.finish(claimed!,{...reply,engine:'Kuber/local-administration'});
 expect((await worker.list(tenant,owner,'main')).find(row=>row.id===task.id)!.status).toBe('blocked');
 await worker.decide(tenant,owner,'main',task.id,'retry');
 await worker.finish((await worker.claim())!,{...reply,engine:'Kuber/local-administration',completion:'complete'});
 expect((await worker.list(tenant,owner,'main')).find(row=>row.id===task.id)!.status).toBe('completed');
});

it('blocks replay after an interrupted tool may have taken effect',async()=>{
 const worker=queue(),task=await worker.create(tenant,owner,'main',input('uncertain'));
 const claimed=await worker.claim();
 await worker.finish(claimed!,{...reply,outcome:'error',effectUncertain:true});
 expect((await worker.get(tenant,owner,'main',task.id)).status).toBe('blocked');
 await expect(worker.decide(tenant,owner,'main',task.id,'retry')).rejects.toMatchObject({statusCode:409});
 await worker.decide(tenant,owner,'main',task.id,'cancel');
 expect(await worker.claim()).toBeNull();
});

it('uses a wakeup subscription that can be partitioned by the production JetStream bus',async()=>{
 const worker=queue(),subscribe=vi.spyOn(cell.bus,'subscribe');
 try{
  await worker.start();
  const subscription=subscribe.mock.calls.find(([value])=>value.name==='orchestrator-wakeup')![0];
  expect(subscription.filter).toEqual([`kuber.${cell.cellId}.agent.OrchestratorTaskChanged.*`]);
  expect(laneFilter(subscription.filter[0]!,3)).toBe(`kuber.${cell.cellId}.agent.OrchestratorTaskChanged.*.3`);
 }finally{worker.stop();subscribe.mockRestore();}
});

it('an administration request uses general tool discovery rather than stopping at a finance keyword lookup',async()=>{
 const previousExecutor=cell.codingExecutor,previousOperators=cell.instanceOperators;
 const unexpected=async()=>{throw Error('Unexpected fixture call');};
 const seen:{question:string;tools:{name:string}[];steps:unknown[]}[]=[];
 cell.instanceOperators=[{tenant,principal:owner}];
 cell.codingExecutor={health:async()=>({status:'ok',model:'fixture'}),submit:unexpected,job:unexpected,retry:unexpected,artifact:unexpected,execute:unexpected,
  assist:async raw=>{
   const request=raw as unknown as {question:string;tools:{name:string}[];steps:unknown[]};seen.push(request);
   if(!request.steps.length)return {action:'tool',tool:'kuber_find_tools',args:{query:'income_breakdown'}};
   if(request.steps.length===1)return {action:'tool',tool:'kuber_income_breakdown',args:{}};
   return {action:'final',draft:'The income lookup is a first step. Budget assumptions are still needed.',status:'blocked'};
  }};
 try{
  const agent=new Copilot(cell,null,null,()=> '2026-11-02',createGovernance(cell));
  const events:CopilotProgress[]=[];
  // 26 Nov 2026: the operator binding alone no longer switches a finance request into development mode.
  const finance:CopilotProgress[]=[];
  await agent.ask({tenant,book:'main',principal:owner},'I need a revenue budget for this business',[],{mode:'auto',budget:'job',accounting:{from:'2026-04-01',to:'2026-11-02',postingDate:'2026-11-02'},onProgress:event=>finance.push(event)}).catch(()=>null);
  expect(finance.find(event=>event.kind==='start')).not.toMatchObject({mode:'administration'});
  expect(seen).toEqual([]);
  const result=await agent.ask({tenant,book:'main',principal:owner},'I need a revenue budget for this business',[],{mode:'administration',budget:'job',accounting:{from:'2026-04-01',to:'2026-11-02',postingDate:'2026-11-02'},onProgress:event=>events.push(event)});
  // Transparency: the run reports its mode and bounds, each step, and each tool call start and result.
  expect(events[0]).toMatchObject({kind:'start',mode:'administration',stepLimit:40});
  expect(events.filter(event=>event.kind==='tool').map(event=>event.kind==='tool'&&`${event.tool}:${event.status}`)).toEqual(['kuber_find_tools:started','kuber_find_tools:ok','kuber_income_breakdown:started','kuber_income_breakdown:ok']);
  expect(events.find(event=>event.kind==='tool'&&event.status==='started')).toMatchObject({detail:'income_breakdown',step:1});
  expect(events.some(event=>event.kind==='phase'&&event.text==='Agent reports it is blocked')).toBe(true);
  expect(result.engine).toBe('Kuber/local-administration');expect(result.completion).toBe('blocked');
  expect(result.trace.map(step=>step.tool)).toEqual(['kuber_find_tools','kuber_income_breakdown']);
  expect(seen[0]!.tools.some(tool=>tool.name==='kuber_bash')).toBe(true);
  expect(seen[1]!.tools.some(tool=>tool.name==='kuber_income_breakdown')).toBe(true);
  expect(seen[0]!.question).toContain('2026-11-02');
 }finally{cell.codingExecutor=previousExecutor;cell.instanceOperators=previousOperators;}
});

it('starts a burst of user decisions without nesting connection-pool transactions',async()=>{
 const worker=queue();
 const tasks=await Promise.all(Array.from({length:24},(_,index)=>worker.create(tenant,owner,'main',input('decision-'+index,false))));
 await Promise.all(tasks.map(task=>worker.decide(tenant,owner,'main',task.id,'start')));
 expect((await worker.list(tenant,owner,'main')).filter(task=>task.status==='queued')).toHaveLength(24);
});

it('folds agent activity into a bounded progress snapshot a person can read',()=>{
 let t=Date.parse('2026-11-03T04:00:00Z');const tracker=new ProgressTracker(2,()=>new Date(t+=1000));
 tracker.apply({kind:'start',mode:'administration',stepLimit:32,deadline:Date.parse('2026-11-03T04:15:00Z')});
 tracker.apply({kind:'phase',text:'Deciding the next step (1 of 32)',step:1});
 tracker.apply({kind:'tool',tool:'kuber_bash',status:'started',detail:'python generate.py',step:1});
 expect(tracker.state.current).toBe('Running bash: python generate.py');
 tracker.apply({kind:'tool',tool:'kuber_bash',status:'ok',detail:'Generated 120 entries',step:1});
 tracker.apply({kind:'tool',tool:'kuber_write_file',status:'ok',detail:'entries.csv',step:2});
 tracker.apply({kind:'tool',tool:'kuber_record',status:'failed',detail:'Refused: not authorized',step:3});
 tracker.apply({kind:'plan',title:'Journal: Salaries March 2025',write:true});
 expect(tracker.state).toMatchObject({attempt:2,step:3,stepLimit:32,mode:'administration',deadline:'2026-11-03T04:15:00.000Z',counts:{tools:3,succeeded:2,failed:1,plans:1,writes:1,files:1}});
 expect(tracker.state.log.map(line=>line.level)).toEqual(['info','info','ok','ok','error','info']);
 expect(tracker.state.log.at(-2)!.text).toBe('record failed: Refused: not authorized');
 for(let index=0;index<100;index++)tracker.apply({kind:'tool',tool:'kuber_bash',status:'ok',detail:'x'.repeat(500)});
 expect(tracker.state.log).toHaveLength(40);expect(tracker.state.log.at(-1)!.text.length).toBeLessThanOrEqual(240);
 tracker.fail(new Error('agent middleware did not answer within 25000 ms'));
 expect(tracker.state.error).toBe('agent middleware did not answer within 25000 ms');expect(tracker.state.finishedAt).toBeDefined();
});

it('explains why a finished attempt needs attention',()=>{
 expect(settleReason(reply)).toEqual({status:'completed',reason:'Finished: the agent answered and confirmed completion.'});
 expect(settleReason({...reply,engine:'Kuber/local-administration'}).reason).toContain('did not confirm');
 expect(settleReason({...reply,outcome:'error'}).reason).toContain('"error"');
 expect(settleReason({...reply,cards:[{kind:'write'} as never,{kind:'write'} as never]}).reason).toBe('2 prepared plans wait for your approval in Q-Kuber. Nothing is posted until you approve.');
});

it('shows live progress while a task runs, keeps it sealed at rest, and records why it stopped',async()=>{
 let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
 const worker=new Orchestrator(cell,async(_task,_signal,progress)=>{
  progress({kind:'start',mode:'administration',stepLimit:32,deadline:Date.now()+900000});
  progress({kind:'tool',tool:'kuber_bash',status:'started',detail:'python generate_entries.py --from 2025-03-01',step:1});
  await gate;
  progress({kind:'tool',tool:'kuber_bash',status:'ok',detail:'Wrote 240 synthetic entries',step:1});
  return {...reply,engine:'Kuber/local-administration'};
 });
 const task=await worker.create(tenant,owner,'main',input('live'));
 await worker.start();
 try{
  let live;
  for(let attempt=0;attempt<200;attempt++){
   live=(await worker.list(tenant,owner,'main')).find(row=>row.id===task.id)!;
   if(live.progress?.current.startsWith('Running bash'))break;
   await new Promise(resolve=>setTimeout(resolve,25));
  }
  expect(live!.status).toBe('running');
  expect(live!.progress).toMatchObject({attempt:1,step:1,stepLimit:32,current:'Running bash: python generate_entries.py --from 2025-03-01'});
  expect(live!.progressAt).not.toBeNull();expect(live!.leaseUntil).not.toBeNull();
  const [row]=await cell.store.tenantTx(tenant,tx=>tx`SELECT progress FROM agent.orchestrator_tasks WHERE task_id=${task.id}`);
  expect(row!.progress).toMatch(/^kb1\./);expect(row!.progress).not.toContain('generate_entries');
  release();
  let done;
  for(let attempt=0;attempt<200;attempt++){
   done=(await worker.list(tenant,owner,'main')).find(row=>row.id===task.id)!;
   if(done.status!=='running')break;
   await new Promise(resolve=>setTimeout(resolve,25));
  }
  expect(done!.status).toBe('blocked');expect(done!.leaseUntil).toBeNull();
  expect(done!.progress!.counts).toMatchObject({tools:1,succeeded:1});
  expect(done!.progress!.outcome).toContain('did not confirm');
  expect(done!.progress!.log.map(line=>line.text)).toContain('bash: Wrote 240 synthetic entries');
 }finally{worker.stop();}
});

it('records the error when an attempt throws instead of leaving a silent blocked task',async()=>{
 const worker=new Orchestrator(cell,async()=>{throw Error('agent middleware did not answer within 25000 ms');});
 const task=await worker.create(tenant,owner,'main',input('throws'));
 await worker.start();
 const errors=vi.spyOn(console,'error').mockImplementation(()=>undefined);
 try{
  let row;
  for(let attempt=0;attempt<200;attempt++){
   row=(await worker.list(tenant,owner,'main')).find(item=>item.id===task.id)!;
   if(row.status==='blocked')break;
   await new Promise(resolve=>setTimeout(resolve,25));
  }
  expect(row!.status).toBe('blocked');
  expect(row!.progress!.error).toBe('agent middleware did not answer within 25000 ms');
  await worker.decide(tenant,owner,'main',task.id,'retry');
  // A retry starts a fresh attempt record; the old attempt's activity is replaced when it is claimed.
  for(let attempt=0;attempt<200;attempt++){
   row=(await worker.list(tenant,owner,'main')).find(item=>item.id===task.id)!;
   if(row.attempts===2&&row.status==='blocked')break;
   await new Promise(resolve=>setTimeout(resolve,25));
  }
  expect(row!.progress!.attempt).toBe(2);
 }finally{worker.stop();errors.mockRestore();}
});

it('AGT-37: a segment that did not finish continues on its own while it makes progress; no segment count stops it',async()=>{
 const checkpoint=(stalls:number,segment=1)=>({version:1 as const,mode:'finance' as const,steps:[{tool:'kuber_accounts',args:{},ok:true,output:'accounts'}],question:{question:'Continue the task'},bookVersion:null,mandateHash:'h',progress:{segment,stalls,done:[],tried:['kuber_account_ledger({}): no such account']}});
 const stopped=(stalls:number,segment=1):CopilotReply=>({...reply,reply:'Partial',outcome:'error',stopReason:'step_limit',continuation:{checkpoint:checkpoint(stalls,segment),why:'its segment of work was saved'}});
 const seen:(string|undefined)[]=[];
 const orchestrator=new Orchestrator(cell,async task=>{seen.push(task.resume?.kind);return task.row.attempts<2?stopped(0):reply;});
 const created=await orchestrator.create(tenant,owner,'main',input('continue'));
 for(let i=0;i<2;i++){const t=await orchestrator.claim();const r=await (orchestrator as unknown as {run:(t:unknown,s:AbortSignal,p:()=>void,c:unknown)=>Promise<CopilotReply>}).run(t,new AbortController().signal,()=>undefined,{stopRequested:()=>false,canSpawn:true});await orchestrator.finish(t!,r,new ProgressTracker(t!.row.attempts));
  if(i===0){const mid=await orchestrator.get(tenant,owner,'main',created.id);expect(mid.status).toBe('queued');expect(mid.progress!.outcome).toMatch(/Continuing automatically \(segment 2\)/);expect(mid.progress!.outcome).not.toMatch(/of up to/);}}
 expect(seen).toEqual([undefined,'continue']);
 expect((await orchestrator.get(tenant,owner,'main',created.id)).status).toBe('completed');
 // no cap: the 30th segment of a task that is still making progress continues
 const long=new Orchestrator(cell,async()=>stopped(0,30));
 const many=await long.create(tenant,owner,'main',input('long'));
 await cell.store.systemTx(tx=>tx`UPDATE agent.orchestrator_tasks SET attempts=29 WHERE task_id=${many.id}`);
 const t1=await long.claim();await long.finish(t1!,stopped(2,30),new ProgressTracker(t1!.row.attempts));
 expect((await long.get(tenant,owner,'main',many.id)).status).toBe('queued');
 // the brake: the workspace's rounds without progress (default 3) stop it for a person, saying what was tried
 const t2=await long.claim();await long.finish(t2!,stopped(3,31),new ProgressTracker(t2!.row.attempts));
 const done=await long.get(tenant,owner,'main',many.id);
 expect(done.status).toBe('blocked');
 expect(done.progress!.outcome).toMatch(/^Needs you: 3 rounds in a row made no progress.*kuber_account_ledger/);
 // a workspace's Admin may set a different brake
 await cell.identity.updateAdminSettings(tenant,owner,{agentStallRounds:5});
 const tuned=await long.create(tenant,owner,'main',input('tuned'));
 const t3=await long.claim();await long.finish(t3!,stopped(3),new ProgressTracker(t3!.row.attempts));
 expect((await long.get(tenant,owner,'main',tuned.id)).status).toBe('queued');
 await cell.identity.updateAdminSettings(tenant,owner,{agentStallRounds:null});
});

it('token plan, phase 1: every round keeps its own sealed progress log, readable only by the task owner',async()=>{
 const checkpoint={version:1 as const,mode:'finance' as const,steps:[{tool:'kuber_accounts',args:{},ok:true,output:'accounts'}],question:{question:'Continue the task'},bookVersion:null,mandateHash:'h',progress:{segment:1,stalls:0,done:[],tried:[]}};
 const partial:CopilotReply={...reply,reply:'Partial',outcome:'error',stopReason:'step_limit',continuation:{checkpoint,why:'its segment of work was saved'}};
 const orchestrator=new Orchestrator(cell,async task=>task.row.attempts<2?partial:reply);
 const created=await orchestrator.create(tenant,owner,'main',input('rounds'));
 for(let i=0;i<2;i++){const t=await orchestrator.claim();const tracker=new ProgressTracker(t!.row.attempts);tracker.line('info',`round ${i+1} work`);
  const r=await (orchestrator as unknown as {run:(t:unknown,s:AbortSignal,p:()=>void,c:unknown)=>Promise<CopilotReply>}).run(t,new AbortController().signal,()=>undefined,{stopRequested:()=>false,canSpawn:true});
  await orchestrator.finish(t!,r,tracker);}
 const rounds=await orchestrator.rounds(tenant,owner,'main',created.id);
 expect(rounds.map(r=>[r.attempt,r.status])).toEqual([[1,'queued'],[2,'completed']]);
 expect(rounds[0]!.progress.log.map(l=>l.text)).toContain('round 1 work');
 expect(rounds[1]!.progress.log.map(l=>l.text)).toContain('round 2 work');
 expect(rounds[1]!.progress.log.map(l=>l.text)).not.toContain('round 1 work');
 const [row]=await cell.store.tenantTx(tenant,tx=>tx<{progress:string}[]>`SELECT progress FROM agent.task_rounds WHERE task_id=${created.id} AND attempt=1`);
 expect(row!.progress).toMatch(/^kb1\./);expect(row!.progress).not.toContain('round 1 work');
 await expect(orchestrator.rounds(tenant,peer,'main',created.id)).rejects.toMatchObject({statusCode:404});
 await cleanup`TRUNCATE agent.task_rounds`;
});

it('AGT-37: a task that stops does not hold up the next task in its project; only an uncertain effect does',async()=>{
 const failed:CopilotReply={...reply,reply:'Could not finish',outcome:'error'};
 const uncertain:CopilotReply={...reply,reply:'A tool was running',outcome:'error',effectUncertain:true};
 const orchestrator=new Orchestrator(cell,async()=>reply);
 const first=await orchestrator.create(tenant,owner,'main',input('queue-moves-on'));
 const second=await orchestrator.create(tenant,owner,'main',input('queue-moves-on'));
 const t1=await orchestrator.claim();expect(t1!.row.task_id).toBe(first.id);
 await orchestrator.finish(t1!,failed,new ProgressTracker(1));
 expect((await orchestrator.get(tenant,owner,'main',first.id)).status).toBe('blocked');
 // the next task in the same project starts without anyone cancelling the stopped one
 const t2=await orchestrator.claim();expect(t2!.row.task_id).toBe(second.id);
 await orchestrator.finish(t2!,uncertain,new ProgressTracker(1));
 // an uncertain effect holds the project until a person looks
 const third=await orchestrator.create(tenant,owner,'main',input('queue-moves-on'));
 expect(await orchestrator.claim()).toBeNull();
 // the stopped task is still on the board and can be retried
 await orchestrator.decide(tenant,owner,'main',second.id,'cancel');
 const t3=await orchestrator.claim();expect(t3!.row.task_id).toBe(third.id);
 await orchestrator.finish(t3!,reply,new ProgressTracker(1));
 await orchestrator.decide(tenant,owner,'main',first.id,'retry');
 expect((await orchestrator.get(tenant,owner,'main',first.id)).status).toBe('queued');
});
