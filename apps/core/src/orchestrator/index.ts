import {authorizeDevelopment} from '../capabilities/instance.ts';
import {createHash,randomUUID} from 'node:crypto';
import { DEFAULT_STALL_ROUNDS, stalledReason } from "../copilot/persistence.ts";
import {z} from 'zod';
import type {TransactionSql} from 'postgres';
import {IsoDate,type EventData} from '@kuber/contracts';
import type {Migration} from '@kuber/eventstore';
import {rlsForTables} from '@kuber/identity';
import type {Cell} from '../cell.ts';
import type {CopilotReply,CopilotProgress} from '../copilot/index.ts';
import {ResourceKey,type Checkpoint,type Question,type Resume,type TaskPlan} from '../agent/runtime-tools.ts';
import type {CheckResult} from '../agent/checker.ts';
import {Triggers} from '../agent/triggers.ts';
import {TaskThread,type IncomingMessage,type ThreadMessage} from '../agent/task-thread.ts';
import {Notifications} from '../agent/notifications.ts';
import {Schedules} from '../agent/schedules.ts';

export const TaskInput=z.strictObject({
  requestId:z.string().uuid(),goal:z.string().trim().min(1).max(2000),
  project:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/).default(''),
  mode:z.enum(['auto','finance','administration']).default('auto'),
  source:z.literal('voice').optional(),
  start:z.boolean().default(true),
  /** AGT-20 resource locks: no two running tasks of a tenant hold the same key. */
  resources:z.array(ResourceKey).max(8).default([]),
  history:z.array(z.object({role:z.enum(['user','assistant']),text:z.string().max(4000)})).max(8).default([]),
  accounting:z.object({from:IsoDate,to:IsoDate,postingDate:IsoDate}).refine(value=>value.from<=value.to,'Invalid accounting period').optional(),
}).refine(input=>input.source!=='voice'||input.mode==='finance','Voice tasks require finance mode');
export type TaskRequest=z.infer<typeof TaskInput>;
export const ORCHESTRATOR_MIGRATIONS:Migration[]=[{id:'agent-orchestrator-001',sql:`
CREATE TABLE agent.orchestrator_tasks (
 tenant_id TEXT NOT NULL, task_id UUID NOT NULL, request_id UUID NOT NULL,
 book_id TEXT NOT NULL, principal TEXT NOT NULL, project TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('not_started','queued','running','blocked','completed','failed','cancelled')),
 input_hash TEXT NOT NULL, payload TEXT NOT NULL, result TEXT,
 attempts INT NOT NULL DEFAULT 0, run_token UUID, lease_until TIMESTAMPTZ,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,task_id), UNIQUE(tenant_id,book_id,principal,request_id)
);
CREATE INDEX orchestrator_ready ON agent.orchestrator_tasks(created_at,task_id) WHERE status='queued';
CREATE UNIQUE INDEX orchestrator_one_project ON agent.orchestrator_tasks(tenant_id,book_id,principal,project) WHERE status='running';
CREATE INDEX orchestrator_admission ON agent.orchestrator_tasks(tenant_id,principal) WHERE status IN ('not_started','queued','running','blocked');
CREATE INDEX orchestrator_owner ON agent.orchestrator_tasks(tenant_id,book_id,principal,created_at DESC);
`+rlsForTables('agent',['orchestrator_tasks'])},
// Transparency layer: live, sealed progress of the current attempt (current step, counts, recent activity, error).
{id:'agent-orchestrator-002',sql:`ALTER TABLE agent.orchestrator_tasks ADD COLUMN progress TEXT, ADD COLUMN progress_at TIMESTAMPTZ;`},
{id:'agent-orchestrator-003',sql:`
CREATE TABLE agent.speech_admission (
 tenant_id TEXT NOT NULL, id UUID NOT NULL, principal TEXT NOT NULL,
 admitted_at TIMESTAMPTZ NOT NULL DEFAULT now(), lease_until TIMESTAMPTZ,
 PRIMARY KEY(tenant_id,id)
);
CREATE INDEX speech_admission_window ON agent.speech_admission(tenant_id,admitted_at);
`+rlsForTables('agent',['speech_admission'])},
// AGT-17: a task can wait for the person's answer and resume from a sealed checkpoint; a running task can be asked to stop.
{id:'agent-orchestrator-004',sql:`
ALTER TABLE agent.orchestrator_tasks DROP CONSTRAINT orchestrator_tasks_status_check;
ALTER TABLE agent.orchestrator_tasks ADD CONSTRAINT orchestrator_tasks_status_check CHECK(status IN ('not_started','queued','running','waiting','blocked','completed','failed','cancelled'));
ALTER TABLE agent.orchestrator_tasks ADD COLUMN checkpoint TEXT, ADD COLUMN resume TEXT, ADD COLUMN stop_requested BOOLEAN NOT NULL DEFAULT false;
DROP INDEX agent.orchestrator_admission;
CREATE INDEX orchestrator_admission ON agent.orchestrator_tasks(tenant_id,principal) WHERE status IN ('not_started','queued','running','waiting','blocked');
`},
// AGT-20: sub-agents. A child task names its parent; resources are lock keys no two running tasks of a tenant share.
{id:'agent-orchestrator-005',sql:`
ALTER TABLE agent.orchestrator_tasks ADD COLUMN parent_id UUID, ADD COLUMN resources TEXT[] NOT NULL DEFAULT '{}', ADD COLUMN depth INT NOT NULL DEFAULT 0;
CREATE INDEX orchestrator_children ON agent.orchestrator_tasks(tenant_id,parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX orchestrator_locks ON agent.orchestrator_tasks USING gin(resources) WHERE status='running';
`},
// AGT-37: a task that stopped (blocked) no longer holds up the tasks queued after it in its project; the queue moves on.
// Only a stop where a tool may have taken effect (an uncertain effect, an expired run) keeps the project held until a person looks.
{id:'agent-orchestrator-006',sql:`
ALTER TABLE agent.orchestrator_tasks ADD COLUMN holds_project BOOLEAN NOT NULL DEFAULT false;
UPDATE agent.orchestrator_tasks SET holds_project=true WHERE status='blocked' AND attempts>0 AND result IS NULL;
`},
// Token plan, phase 1 (laksh, 26-27 Nov 2026: "Task cycle should be properly documented at every phase so that debugging is
// easy"): the progress log of every round, not only the latest. Sealed like the live progress; one row per attempt.
{id:'agent-orchestrator-007',sql:`
CREATE TABLE agent.task_rounds (
 tenant_id TEXT NOT NULL, task_id UUID NOT NULL, attempt INT NOT NULL, status TEXT NOT NULL, progress TEXT NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,task_id,attempt));
`+rlsForTables('agent',['task_rounds'])}];

const LOG_LINES=40;
export type ProgressLine={at:string;level:'info'|'ok'|'error';text:string};
/** What a person sees about a task's current or last attempt. */
export type TaskProgress={
  attempt:number;startedAt:string;finishedAt?:string;
  mode?:'administration'|'finance';stepLimit?:number;deadline?:string;
  step:number;current:string;
  counts:{tools:number;succeeded:number;failed:number;plans:number;writes:number;files:number};
  log:ProgressLine[];error?:string;outcome?:string;
  /** The task brief and step plan the agent keeps current (AGT-17). */
  plan?:TaskPlan;
  /** The question the task is waiting on. */
  question?:Question;
  /** The independent check of the result (AGT-18). */
  check?:CheckResult;
};
const FILE_TOOLS=new Set(['kuber_write_file','kuber_edit_file']);
const label=(tool:string)=>tool.replace(/^kuber_/,'').replaceAll('_',' ');
const clip=(text:string,max=240)=>text.length>max?text.slice(0,max-1)+'…':text;
const errorText=(error:unknown)=>clip(error instanceof Error?(error.name==='AbortError'?'The worker stopped this attempt (lease lost or shutdown).':error.message||error.name):String(error));

/** Folds copilot progress events into a bounded snapshot. Pure, so it is testable without a worker. */
export class ProgressTracker {
  readonly state:TaskProgress;
  constructor(attempt:number,private now:()=>Date=()=>new Date()){
    this.state={attempt,startedAt:this.now().toISOString(),step:0,current:'Starting',counts:{tools:0,succeeded:0,failed:0,plans:0,writes:0,files:0},log:[]};
    this.line('info',`Attempt ${attempt} started`);
  }
  line(level:ProgressLine['level'],text:string){
    this.state.log.push({at:this.now().toISOString(),level,text:clip(text)});
    if(this.state.log.length>LOG_LINES)this.state.log.splice(0,this.state.log.length-LOG_LINES);
  }
  apply(event:CopilotProgress){
    const s=this.state;
    switch(event.kind){
      case 'start':
        s.mode=event.mode;s.stepLimit=event.stepLimit;s.deadline=new Date(event.deadline).toISOString();
        s.current=event.mode==='administration'?'Working with development tools':'Working on the books';
        this.line('info',`${event.mode==='administration'?'Development':'Finance'} agent started. It works in segments, saving progress after each, and keeps going until the goal is met or it needs you.`);
        break;
      case 'phase':
        if(event.step)s.step=event.step;
        s.current=event.text;
        if(!event.text.startsWith('Deciding the next step'))this.line('info',event.text);
        break;
      case 'tool':{
        if(event.step)s.step=event.step;
        const name=label(event.tool);
        if(event.status==='started'){s.current=`Running ${name}${event.detail?': '+event.detail:''}`;break;}
        s.counts.tools++;
        if(event.status==='ok'){s.counts.succeeded++;if(FILE_TOOLS.has(event.tool))s.counts.files++;this.line('ok',`${name}${event.detail?': '+event.detail:''}`);}
        else{s.counts.failed++;this.line('error',`${name} failed${event.detail?': '+event.detail:''}`);}
        break;
      }
      case 'plan':
        s.counts.plans++;if(event.write)s.counts.writes++;
        this.line('info',`${event.write?'Prepared for approval':'Prepared'}: ${event.title}`);
        break;
      case 'plan_update':{
        const first=!s.plan;s.plan=event.plan;
        const done=event.plan.steps.filter(step=>step.status==='done').length;
        this.line('info',first?`Plan: ${event.plan.steps.length} steps for ${event.plan.objective}`:`Plan updated: ${done} of ${event.plan.steps.length} steps done`);
        break;
      }
      case 'check':
        s.check=event.check;
        this.line(event.check.verdict==='pass'?'ok':'error',event.check.verdict==='pass'?`Independent check passed (${event.check.by==='rules'?'rules':'rules and model'})`:`Independent check failed: ${event.check.findings[0]??'see the result'}`);
        break;
      case 'question':
        s.question=event.question;s.current='Waiting for your answer';
        this.line('info',`Asked you: ${event.question.question}`);
        break;
    }
  }
  fail(error:unknown){const text=errorText(error);this.state.error=text;this.state.current='Stopped with an error';this.state.finishedAt=this.now().toISOString();this.line('error',text);}
  settle(status:string,reason:string){this.state.outcome=reason;this.state.current=status==='completed'?'Completed':status==='waiting'?'Waiting for your answer':status==='cancelled'?'Stopped':status==='queued'?'Continuing':'Needs your attention';if(status!=='waiting')delete this.state.question;this.state.finishedAt=this.now().toISOString();this.line(status==='completed'?'ok':status==='queued'?'info':'error',reason);}
}

/** Why a finished attempt is completed or blocked, in words a person can act on. */
export function settleReason(result:CopilotReply):{status:'completed'|'blocked'|'waiting'|'cancelled';reason:string}{
  if(result.waitingFor&&result.checkpoint&&!result.effectUncertain)return {status:'waiting',reason:'Waiting for your answer to continue.'};
  if(result.stoppedByUser&&!result.effectUncertain)return {status:'cancelled',reason:'Stopped at your request at a step boundary. Nothing after that step ran.'};
  if(result.effectUncertain)return {status:'blocked',reason:'Needs you: the last tool may have taken effect. Inspect the workspace or pending plans before starting new work.'};
  if(result.needs)return {status:'blocked',reason:`Needs you: ${result.needs}.`};
  if(result.check?.verdict==='fail')return {status:'blocked',reason:`The independent check did not pass: ${result.check.findings.slice(0,3).join(' ')}`};
  const writes=result.cards.filter(card=>card.kind==='write').length;
  const confirmed=result.engine!=='Kuber/local-administration'||result.completion==='complete';
  if(result.outcome==='answered'&&confirmed&&!writes)return {status:'completed',reason:'Finished: the agent answered and confirmed completion.'};
  if(writes)return {status:'blocked',reason:`${writes} prepared plan${writes===1?'':'s'} wait${writes===1?'s':''} for your approval in Q-Kuber. Nothing is posted until you approve.`};
  if(result.outcome!=='answered')return {status:'blocked',reason:`The agent stopped with outcome "${result.outcome}". Read the result below before retrying.`};
  return {status:'blocked',reason:result.completion==='blocked'?'The agent reported it is blocked. Read the result below.':'The agent did not confirm the work is complete (for example the step or time limit was reached). Read the result below.'};
}

type TaskStatus=EventData<'OrchestratorTaskChanged'>['status'];
type Row={tenant_id:string;task_id:string;book_id:string;principal:string;project:string;status:TaskStatus;payload:string;result:string|null;attempts:number;run_token:string|null;lease_until:Date|null;created_at:Date;updated_at:Date;progress:string|null;progress_at:Date|null;checkpoint?:string|null;resume?:string|null;stop_requested?:boolean;parent_id?:string|null;resources?:string[];depth?:number};
export type Task={id:string;book:string;project:string;status:string;goal:string;mode:TaskRequest['mode'];source?:TaskRequest['source'];attempts:number;createdAt:string;updatedAt:string;result:CopilotReply|null;progress:TaskProgress|null;progressAt:string|null;leaseUntil:string|null;
  /** The question a waiting task asks (AGT-17). */
  question:Question|null;
  /** The agent's plan for the task, as last recorded. */
  plan:TaskPlan|null;
  stopRequested:boolean;
  /** AGT-20: the task this one was split from, and the lock keys it holds while running. */
  parentId:string|null;resources:string[]};
export type ClaimedTask={row:Row;input:TaskRequest;resume?:Resume};
/** What a run receives besides the task: the checkpoint to resume from and the person's stop request. */
export type RunContext={resume?:Resume;stopRequested:()=>boolean;
  /** AGT-29: people's messages on the task's thread the agent has not read yet (each returned once). */
  messages?:()=>Promise<IncomingMessage[]>;
  /** AGT-30: this attempt tries the task again after it failed or was blocked (not a resume with an answer). */
  retry?:boolean;
  /** A top-level task may split into subtasks; a subtask may not split again. */
  canSpawn:boolean};
type RunTask=(task:ClaimedTask,signal:AbortSignal,onProgress:(event:CopilotProgress)=>void,context:RunContext)=>Promise<CopilotReply>;
const ACTIVE=['not_started','queued','running','waiting','blocked'];
/** A subtask in one of these states is finished as far as its parent is concerned. */
const SETTLED=['completed','blocked','failed','cancelled'];
const context=(id:string,part:string)=>`orchestrator|${id}|${part}`;
const PROGRESS_MS=1000;

const conflict=(message:string,statusCode=409)=>Object.assign(new Error(message),{statusCode});

/** PostgreSQL owns admission, claims and fencing. JetStream notifications only wake the workers. */
export class Orchestrator {
  private stopped=false;
  private started=false;
  private active=new Map<string,AbortController>();
  /** Running tasks on this process whose owner asked them to stop (the database flag covers other processes). */
  private stops=new Set<string>();
  private timer:ReturnType<typeof setInterval>|undefined;
  private scheduleTimer:ReturnType<typeof setInterval>|undefined;
  private pumping=false;
  constructor(private cell:Cell,private run:RunTask,readonly concurrency=4){
    if(!Number.isInteger(concurrency)||concurrency<1||concurrency>32)throw Error('Orchestrator concurrency must be 1..32');
  }

  private async authorize(tenant:string,principal:string,book:string,mode:TaskRequest['mode'],tx?:TransactionSql){
    if(mode==='administration'){await authorizeDevelopment(this.cell,tenant,principal,book,tx);return;}
    await this.cell.identity.authorize(tenant,principal,'copilot',{book},tx);
  }

  async create(tenant:string,principal:string,book:string,raw:unknown):Promise<Task>{
    const input=TaskInput.parse(raw);
    await this.authorize(tenant,principal,book,input.mode);
    const inputHash=createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const keys=await this.cell.store.keys(tenant);
    const row=await this.cell.store.tenantTx(tenant,async tx=>{
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${'orchestrator:'+tenant},0))`;
      const [existing]=await tx<Row[]>`SELECT * FROM agent.orchestrator_tasks WHERE tenant_id=${tenant} AND book_id=${book} AND principal=${principal} AND request_id=${input.requestId}`;
      if(existing){const [hash]=await tx`SELECT input_hash FROM agent.orchestrator_tasks WHERE tenant_id=${tenant} AND task_id=${existing.task_id}`;if(hash!.input_hash!==inputHash)throw conflict('This request id already names different work');return existing;}
      const [count]=await tx`SELECT count(*)::int AS total,count(*) FILTER(WHERE principal=${principal})::int AS person FROM agent.orchestrator_tasks WHERE tenant_id=${tenant} AND status IN ${tx(ACTIVE)}`;
      if(count!.total>=1000||count!.person>=100)throw conflict('The task queue is full. Finish or cancel existing work before adding more.',429);
      const id=randomUUID(),project=input.project||'task-'+id.slice(0,8),payload=keys.sealJson({...input,project},context(id,'input'));
      const [created]=await tx<Row[]>`INSERT INTO agent.orchestrator_tasks(tenant_id,task_id,request_id,book_id,principal,project,status,input_hash,payload,resources)
        VALUES(${tenant},${id},${input.requestId},${book},${principal},${project},${input.start?'queued':'not_started'},${inputHash},${payload},${input.resources}) RETURNING *`;
      await this.notify(tenant,id,book,created!.status,principal,tx);
      return created!;
    });
    this.wake();
    return this.view(row);
  }

  async list(tenant:string,principal:string,book:string):Promise<Task[]>{
    await this.cell.identity.authorize(tenant,principal,'self',{book});
    const rows=await this.cell.store.tenantTx(tenant,tx=>tx<Row[]>`SELECT * FROM agent.orchestrator_tasks WHERE tenant_id=${tenant} AND book_id=${book} AND principal=${principal} ORDER BY (status IN ('not_started','queued','running','waiting','blocked')) DESC,created_at DESC,task_id DESC LIMIT 100`);
    return Promise.all(rows.map(row=>this.view(row)));
  }

  async get(tenant:string,principal:string,book:string,id:string):Promise<Task>{
    await this.cell.identity.authorize(tenant,principal,'self',{book});
    const [row]=await this.cell.store.tenantTx(tenant,tx=>tx<Row[]>`SELECT * FROM agent.orchestrator_tasks WHERE tenant_id=${tenant} AND book_id=${book} AND principal=${principal} AND task_id=${id}`);
    if(!row)throw conflict('Task not found',404);
    return this.view(row);
  }

  /** Admit ephemeral provider work across core instances without retaining any speech content. */
  async withSpeechSlot<T>(tenant: string, principal: string, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    const id = randomUUID();
    await this.cell.store.tenantTx(tenant, async tx => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${'speech:'+tenant},0))`;
      signal.throwIfAborted();
      await tx`DELETE FROM agent.speech_admission WHERE tenant_id=${tenant} AND admitted_at<=now()-interval '1 minute'`;
      const [count] = await tx<{ total: number; person: number; running: number; person_running: number }[]>`
        SELECT count(*)::int AS total, count(*) FILTER(WHERE principal=${principal})::int AS person,
          count(*) FILTER(WHERE lease_until>now())::int AS running,
          count(*) FILTER(WHERE principal=${principal} AND lease_until>now())::int AS person_running
        FROM agent.speech_admission WHERE tenant_id=${tenant}`;
      if (count!.total >= 60 || count!.person >= 12 || count!.running >= 4 || count!.person_running >= 1) {
        throw conflict('Voice processing is busy. Wait a moment and try again.', 429);
      }
      await tx`INSERT INTO agent.speech_admission (tenant_id,id,principal,lease_until)
        VALUES (${tenant},${id},${principal},now()+interval '45 seconds')`;
    });
    try {
      signal.throwIfAborted();
      return await run();
    } finally {
      await this.cell.store.tenantTx(tenant, tx => tx`UPDATE agent.speech_admission SET lease_until=NULL WHERE tenant_id=${tenant} AND id=${id}`)
        .catch(() => console.warn('Could not release a speech admission lease. It will expire automatically.'));
    }
  }

  /**
   * A person's decision on their own task: start, retry, cancel, answer (a waiting task resumes from its
   * checkpoint with the answer) or stop (a running task ends at its next step boundary; never mid-tool).
   */
  async decide(tenant:string,principal:string,book:string,id:string,action:'start'|'retry'|'cancel'|'answer'|'stop',detail:{answer?:string}={}){
    await this.cell.identity.authorize(tenant,principal,'self',{book});
    const keys=await this.cell.store.keys(tenant);
    let stopLocal=false;
    await this.cell.store.tenantTx(tenant,async tx=>{
      const [row]=await tx<Row[]>`SELECT * FROM agent.orchestrator_tasks WHERE tenant_id=${tenant} AND task_id=${id} AND book_id=${book} AND principal=${principal} FOR UPDATE`;
      if(!row)throw conflict('Task not found',404);
      const input=keys.openJson<TaskRequest>(row.payload,context(id,'input'));
      await this.authorize(tenant,principal,book,input.mode,tx);
      if(action==='stop'&&row.status==='running'){
        await tx`UPDATE agent.orchestrator_tasks SET stop_requested=true,updated_at=now() WHERE tenant_id=${tenant} AND task_id=${id}`;
        stopLocal=true;return;
      }
      if(action==='answer'){
        const answer=(detail.answer??'').trim();
        if(!answer||answer.length>2000)throw conflict('Give an answer of up to 2,000 characters.',400);
        if(row.status!=='waiting'||!row.checkpoint)throw conflict('This task is not waiting for an answer. Refresh before deciding.');
        const [open]=await tx<{n:number}[]>`SELECT count(*)::int AS n FROM agent.orchestrator_tasks WHERE tenant_id=${tenant} AND parent_id=${id}`;
        if(open!.n)throw conflict('This task waits for its subtasks, not for an answer. It continues when they finish.');
        const checkpoint=keys.openJson<Checkpoint>(row.checkpoint,context(id,'checkpoint'));
        const resume=keys.sealJson({checkpoint,answer,answeredBy:principal} satisfies Resume,context(id,'resume'));
        await tx`UPDATE agent.orchestrator_tasks SET status='queued',resume=${resume},checkpoint=NULL,run_token=NULL,lease_until=NULL,updated_at=now() WHERE tenant_id=${tenant} AND task_id=${id}`;
        await this.notify(tenant,id,book,'queued',principal,tx);
        // The answer is part of the task's thread; the run receives it as the answer, so it is marked read for the next attempt.
        await new TaskThread(this.cell).insert(tx,tenant,book,row,principal,'person',answer,row.attempts+1);
        return;
      }
      if(action==='retry'&&row.result&&keys.openJson<CopilotReply>(row.result,context(id,'result')).effectUncertain) {
        throw conflict('The last tool may have taken effect. Inspect the workspace or pending plans before starting new work.');
      }
      if(action==='cancel'&&row.status==='running')throw conflict('This task is running. Stop it instead: it ends at its next step, so an uncertain tool action is never repeated.');
      const allowed=action==='start'?['not_started']:action==='retry'?['blocked','failed']:['not_started','queued','waiting','blocked','failed'];
      if(!allowed.includes(row.status))throw conflict('The task state changed. Refresh before deciding.');
      const status=action==='retry'||action==='start'?'queued':'cancelled';
      // Retry goes on from the saved work when there is some, with a fresh allowance of rounds without progress.
      const kept=action==='retry'&&row.checkpoint?keys.openJson<Checkpoint>(row.checkpoint,context(id,'checkpoint')):null;
      const resume=kept?keys.sealJson({checkpoint:{...kept,...(kept.progress?{progress:{...kept.progress,stalls:0,failedSignatures:[]}}:{})},answer:`it needed a person (${kept.question.why??'see its last message'}), who has now asked it to continue`,answeredBy:principal,kind:'continue'} satisfies Resume,context(id,'resume')):null;
      await tx`UPDATE agent.orchestrator_tasks SET status=${status},result=NULL,checkpoint=NULL,resume=${resume},stop_requested=false,run_token=NULL,lease_until=NULL,updated_at=now() WHERE tenant_id=${tenant} AND task_id=${id}`;
      await this.notify(tenant,id,book,status,principal,tx);
      if(status==='cancelled'){
        // Cancelling a parent cancels its unstarted subtasks and asks running ones to stop at their next step.
        const children=await tx<{task_id:string}[]>`UPDATE agent.orchestrator_tasks SET status='cancelled',run_token=NULL,lease_until=NULL,updated_at=now()
          WHERE tenant_id=${tenant} AND parent_id=${id} AND status IN ('not_started','queued','waiting') RETURNING task_id`;
        for(const c of children)await this.notify(tenant,c.task_id,book,'cancelled',principal,tx);
        await tx`UPDATE agent.orchestrator_tasks SET stop_requested=true WHERE tenant_id=${tenant} AND parent_id=${id} AND status='running'`;
        if(row.parent_id)await this.resumeParent(tx,keys,tenant,row.parent_id);
      }
    });
    if(stopLocal)this.stops.add(id);
    this.wake();
  }

  /**
   * AGT-29: write on a task's shared thread. The owner's message on a task waiting for their answer is
   * that answer (the task resumes with it); any other message waits for the agent's next step or run.
   */
  async postMessage(tenant:string,principal:string,book:string,id:string,text:string):Promise<{message:ThreadMessage|null;answered:boolean}>{
    const thread=new TaskThread(this.cell);
    const [row]=await this.cell.store.tenantTx(tenant,tx=>tx<Row[]>`SELECT * FROM agent.orchestrator_tasks WHERE tenant_id=${tenant} AND task_id=${id} AND book_id=${book}`);
    if(row&&row.principal===principal&&row.status==='waiting'&&row.checkpoint&&!row.parent_id){
      const [open]=await this.cell.store.tenantTx(tenant,tx=>tx<{n:number}[]>`SELECT count(*)::int AS n FROM agent.orchestrator_tasks WHERE tenant_id=${tenant} AND parent_id=${id}`);
      if(!open!.n){await this.decide(tenant,principal,book,id,'answer',{answer:text});return {message:null,answered:true};}
    }
    const message=await thread.post(tenant,book,principal,id,text);
    this.wake();
    return {message,answered:false};
  }

  private async notify(tenant:string,id:string,book:string,status:TaskStatus,principal:string,tx:TransactionSql){
    await this.cell.store.append('agent',tenant,{streamId:`${tenant}/orchestrator/${id}`,expected:'any',events:[{type:'OrchestratorTaskChanged',data:{taskId:id,bookId:book,status}}]},{principal},tx);
  }

  private async view(row:Row):Promise<Task>{
    const keys=await this.cell.store.keys(row.tenant_id);
    const input=keys.openJson<TaskRequest>(row.payload,context(row.task_id,'input'));
    const result=row.result?keys.openJson<CopilotReply>(row.result,context(row.task_id,'result')):null;
    const progress=row.progress?keys.openJson<TaskProgress>(row.progress,context(row.task_id,'progress')):null;
    return {id:row.task_id,book:row.book_id,project:row.project,status:row.status,goal:input.goal,mode:input.mode,source:input.source,attempts:row.attempts,createdAt:row.created_at.toISOString(),updatedAt:row.updated_at.toISOString(),
      result,progress,
      progressAt:row.progress_at?.toISOString()??null,leaseUntil:row.status==='running'&&row.lease_until?row.lease_until.toISOString():null,
      question:row.status==='waiting'?result?.waitingFor??progress?.question??null:null,
      plan:progress?.plan??result?.plan??null,stopRequested:!!row.stop_requested,parentId:row.parent_id??null,resources:row.resources??[]};
  }

  async claim():Promise<ClaimedTask|null>{
    const row=await this.cell.store.systemTx(async tx=>{
      // An expired execution is uncertain. Block it for review instead of replaying tool effects.
      const expired=await tx<{tenant_id:string;parent_id:string|null}[]>`UPDATE agent.orchestrator_tasks SET status='blocked',holds_project=true,run_token=NULL,lease_until=NULL,updated_at=now() WHERE status='running' AND lease_until<now() RETURNING tenant_id,parent_id`;
      for(const e of expired)if(e.parent_id)await this.resumeParent(tx,await this.cell.store.keys(e.tenant_id),e.tenant_id,e.parent_id);
      const [candidate]=await tx<Row[]>`SELECT q.* FROM agent.orchestrator_tasks q WHERE q.status='queued'
        AND NOT EXISTS(SELECT 1 FROM agent.orchestrator_tasks r WHERE r.tenant_id=q.tenant_id AND r.book_id=q.book_id AND r.principal=q.principal AND r.project=q.project AND (r.status IN ('running','waiting') OR (r.status='blocked' AND r.holds_project)))
        AND NOT EXISTS(SELECT 1 FROM agent.orchestrator_tasks r WHERE r.tenant_id=q.tenant_id AND r.status='running' AND r.resources && q.resources)
        AND (SELECT count(*) FROM agent.orchestrator_tasks r WHERE r.tenant_id=q.tenant_id AND r.status='running')<4
        AND (SELECT count(*) FROM agent.orchestrator_tasks r WHERE r.tenant_id=q.tenant_id AND r.principal=q.principal AND r.status='running')<2
        ORDER BY q.created_at,q.task_id FOR UPDATE OF q SKIP LOCKED LIMIT 1`;
      if(!candidate)return null;
      const [lock]=await tx`SELECT pg_try_advisory_xact_lock(hashtextextended(${'orchestrator:'+candidate.tenant_id},0)) AS acquired`;
      if(!lock!.acquired)return null;
      // Recheck limits after acquiring the shared tenant admission/claim lock.
      const [count]=await tx`SELECT count(*)::int AS total,count(*) FILTER(WHERE principal=${candidate.principal})::int AS person FROM agent.orchestrator_tasks WHERE tenant_id=${candidate.tenant_id} AND status='running'`;
      if(count!.total>=4||count!.person>=2)return null;
      const [busy]=await tx`SELECT 1 FROM agent.orchestrator_tasks WHERE tenant_id=${candidate.tenant_id} AND book_id=${candidate.book_id} AND principal=${candidate.principal} AND project=${candidate.project} AND (status IN ('running','waiting') OR (status='blocked' AND holds_project)) LIMIT 1`;
      if(busy)return null;
      const [locked]=await tx`SELECT 1 FROM agent.orchestrator_tasks WHERE tenant_id=${candidate.tenant_id} AND status='running' AND resources && ${candidate.resources??[]}::text[] LIMIT 1`;
      if(locked)return null;
      const token=randomUUID();
      const [claimed]=await tx<Row[]>`UPDATE agent.orchestrator_tasks SET status='running',run_token=${token},lease_until=now()+interval '90 seconds',attempts=attempts+1,progress=NULL,progress_at=NULL,stop_requested=false,updated_at=now() WHERE tenant_id=${candidate.tenant_id} AND task_id=${candidate.task_id} AND status='queued' RETURNING *`;
      return claimed??null;
    });
    if(!row)return null;
    const keys=await this.cell.store.keys(row.tenant_id);
    const input=keys.openJson<TaskRequest>(row.payload,context(row.task_id,'input'));
    const resume=row.resume?keys.openJson<Resume>(row.resume,context(row.task_id,'resume')):undefined;
    return {row,input,...(resume?{resume}:{})};
  }

  /** AGT-37: the workspace's rounds without progress before a task stops for a person (its Admin's setting, else 3). */
  private async stallRounds(tenant:string){
    try{return (await this.cell.identity.adminSettings(tenant)).agentStallRounds??DEFAULT_STALL_ROUNDS;}catch{return DEFAULT_STALL_ROUNDS;}
  }

  /** Saves the attempt's progress snapshot. Fenced by the run token, so a stale worker cannot overwrite a newer attempt. */
  async saveProgress(task:ClaimedTask,progress:TaskProgress){
    const row=task.row,keys=await this.cell.store.keys(row.tenant_id);
    const sealed=keys.sealJson(progress,context(row.task_id,'progress'));
    const rows=await this.cell.store.systemTx(tx=>tx`UPDATE agent.orchestrator_tasks SET progress=${sealed},progress_at=now() WHERE tenant_id=${row.tenant_id} AND task_id=${row.task_id} AND run_token=${row.run_token} RETURNING task_id`);
    return rows.length>0;
  }

  async finish(task:ClaimedTask,result:CopilotReply,tracker?:ProgressTracker){
    const row=task.row,keys=await this.cell.store.keys(row.tenant_id);
    // The checkpoint holds earlier tool outputs: sealed in its own column, never part of the visible result.
    const {checkpoint:cp,continuation,saved,...visible}=result;
    const sealed=keys.sealJson(visible,context(row.task_id,'result'));
    const settled=settleReason(result);
    // AGT-37: a segment that did not finish continues on its own from its checkpoint, with a new approach, for as long as
    // the task keeps making progress. It stops only when a person must act (settleReason says what) or when the
    // workspace's "rounds without progress" in a row produced nothing new; no count of steps or segments ends it.
    const stallRounds=continuation?await this.stallRounds(row.tenant_id):DEFAULT_STALL_ROUNDS;
    const segProgress=continuation?.checkpoint.progress;
    const stalled=!!continuation&&(segProgress?.stalls??0)>=stallRounds;
    const autoContinue=!!continuation&&settled.status==='blocked'&&!result.effectUncertain&&!result.stoppedByUser&&!result.needs&&!stalled;
    const {status,reason}=autoContinue?{status:'queued' as const,reason:`Continuing automatically (segment ${(segProgress?.segment??row.attempts)+1}): the last segment stopped because ${continuation!.why}.`}
      :stalled&&segProgress&&settled.status==='blocked'&&!result.effectUncertain&&!result.needs?{status:'blocked' as const,reason:stalledReason(segProgress,continuation!.why)}:settled;
    // A task blocked for a person keeps its work too, so Retry continues it instead of starting over (12 Dec 2026).
    const kept=status==='waiting'?cp:status==='blocked'&&!result.effectUncertain?saved??continuation?.checkpoint:undefined;
    const checkpoint=kept?keys.sealJson(kept,context(row.task_id,'checkpoint')):null;
    const resume=autoContinue?keys.sealJson({checkpoint:continuation!.checkpoint,answer:continuation!.why,answeredBy:'agent:orchestrator',kind:'continue',stallRounds} satisfies Resume,context(row.task_id,'resume')):null;
    tracker?.settle(status,reason);
    const progress=tracker?keys.sealJson(tracker.state,context(row.task_id,'progress')):null;
    return this.cell.store.tenantTx(row.tenant_id,async tx=>{
      const rows=await tx`UPDATE agent.orchestrator_tasks SET status=${status},holds_project=${status==='blocked'&&!!result.effectUncertain},result=${sealed},checkpoint=${checkpoint},resume=${resume},stop_requested=false,progress=COALESCE(${progress}::text,progress),progress_at=CASE WHEN ${progress}::text IS NULL THEN progress_at ELSE now() END,lease_until=NULL,run_token=NULL,updated_at=now()
        WHERE tenant_id=${row.tenant_id} AND task_id=${row.task_id} AND status='running' AND run_token=${row.run_token} AND lease_until>now() RETURNING task_id`;
      if(!rows.length)return false;
      if(progress)await this.keepRound(tx,row,status,progress);
      await this.notify(row.tenant_id,row.task_id,row.book_id,status,row.principal,tx);
      // AGT-29: the agent's question or reply joins the task's thread (not a subtask's, nor a wait for its own subtasks).
      const said=status==='queued'?null:status==='waiting'?(result.spawn?.length?null:result.waitingFor?.question??null):result.reply;
      if(!row.parent_id&&said?.trim())await new TaskThread(this.cell).insert(tx,row.tenant_id,row.book_id,row,'agent:kuber','agent',said.trim(),null);
      if(status==='waiting'&&result.spawn?.length&&(row.depth??0)===0)await this.spawn(tx,keys,row,result.spawn);
      if(row.parent_id)await this.resumeParent(tx,keys,row.tenant_id,row.parent_id);
      return true;
    }).then(async ok=>{this.wake();return ok;});
  }

  /** Token plan, phase 1: keep this round's sealed progress log beside the task, so every round stays readable. */
  private async keepRound(tx:TransactionSql,row:Row,status:string,sealedProgress:string){
    await tx`INSERT INTO agent.task_rounds(tenant_id,task_id,attempt,status,progress) VALUES(${row.tenant_id},${row.task_id},${row.attempts},${status},${sealedProgress})
      ON CONFLICT (tenant_id,task_id,attempt) DO UPDATE SET status=EXCLUDED.status,progress=EXCLUDED.progress,created_at=now()`;
  }

  /** Token plan, phase 1: the progress log of every round of a task the person owns, oldest first. */
  async rounds(tenant:string,principal:string,book:string,id:string):Promise<{attempt:number;status:string;at:string;progress:TaskProgress}[]>{
    await this.get(tenant,principal,book,id);
    const keys=await this.cell.store.keys(tenant);
    const rows=await this.cell.store.tenantTx(tenant,tx=>tx<{attempt:number;status:string;progress:string;created_at:Date}[]>`SELECT attempt,status,progress,created_at FROM agent.task_rounds WHERE tenant_id=${tenant} AND task_id=${id} ORDER BY attempt`);
    return rows.map(r=>({attempt:r.attempt,status:r.status,at:r.created_at.toISOString(),progress:keys.openJson<TaskProgress>(r.progress,context(id,'progress'))}));
  }

  /** AGT-20: create a waiting parent's subtasks (same person, book and mandate; one level deep; their own projects and locks). */
  private async spawn(tx:TransactionSql,keys:Awaited<ReturnType<Cell['store']['keys']>>,parent:Row,subtasks:NonNullable<CopilotReply['spawn']>){
    const input=keys.openJson<TaskRequest>(parent.payload,context(parent.task_id,'input'));
    for(const [i,sub] of subtasks.slice(0,4).entries()){
      const id=randomUUID(),project=`${parent.project.slice(0,70)}.s${i+1}`;
      const child:TaskRequest={requestId:randomUUID(),goal:`${sub.goal}\n\nThis is subtask ${i+1} of ${subtasks.length} of a larger task ("${sub.title}"). Work only on this; another agent does the rest.`.slice(0,2000),
        project,mode:input.mode==='administration'?'administration':'finance',start:true,history:[],resources:sub.resources,...(input.accounting?{accounting:input.accounting}:{})};
      const payload=keys.sealJson(child,context(id,'input'));
      const hash=createHash('sha256').update(JSON.stringify(child)).digest('hex');
      await tx`INSERT INTO agent.orchestrator_tasks(tenant_id,task_id,request_id,book_id,principal,project,status,input_hash,payload,resources,parent_id,depth)
        VALUES(${parent.tenant_id},${id},${child.requestId},${parent.book_id},${parent.principal},${project},'queued',${hash},${payload},${sub.resources},${parent.task_id},1)`;
      await this.notify(parent.tenant_id,id,parent.book_id,'queued',parent.principal,tx);
      // GASTI AGENT_SPAWNED (agent-agent): the parent task's agent handed this part of the work to a subtask agent.
      await this.cell.store.append('agent',parent.tenant_id,{streamId:`${parent.tenant_id}/orchestrator/${parent.task_id}`,expected:'any',events:[{type:'AgentSubtaskSpawned',
        data:{taskId:id,parentTaskId:parent.task_id,bookId:parent.book_id,depth:1,inputHash:hash,title:String(sub.title??'').slice(0,200),by:parent.principal}}]},{principal:parent.principal},tx);
    }
  }

  /** When every subtask of a waiting parent has settled, queue the parent to continue with their results. */
  private async resumeParent(tx:TransactionSql,keys:Awaited<ReturnType<Cell['store']['keys']>>,tenant:string,parentId:string){
    const [parent]=await tx<Row[]>`SELECT * FROM agent.orchestrator_tasks WHERE tenant_id=${tenant} AND task_id=${parentId} FOR UPDATE`;
    if(!parent||parent.status!=='waiting'||!parent.checkpoint)return;
    const children=await tx<Row[]>`SELECT * FROM agent.orchestrator_tasks WHERE tenant_id=${tenant} AND parent_id=${parentId} ORDER BY project`;
    if(!children.length||children.some(c=>!SETTLED.includes(c.status)))return;
    const parts=children.map((c,i)=>{
      const r=c.result?keys.openJson<CopilotReply>(c.result,context(c.task_id,'result')):null;
      const plans=r?.cards.filter(card=>card.kind==='write').map(card=>`${card.title} (${card.planId})`)??[];
      return [`Subtask ${i+1} (${c.task_id}): ${c.status}${r?.check?`; independent check ${r.check.verdict}`:''}`,
        r?r.reply.slice(0,1500):'No result was recorded (the attempt was interrupted or cancelled).',
        ...(plans.length?[`Plans prepared for approval: ${plans.join('; ')}`]:[])].join('\n');
    });
    const checkpoint=keys.openJson<Checkpoint>(parent.checkpoint,context(parentId,'checkpoint'));
    const resume=keys.sealJson({checkpoint,answer:parts.join('\n\n'),answeredBy:'agent:orchestrator',kind:'subtasks'} satisfies Resume,context(parentId,'resume'));
    await tx`UPDATE agent.orchestrator_tasks SET status='queued',resume=${resume},checkpoint=NULL,run_token=NULL,lease_until=NULL,updated_at=now() WHERE tenant_id=${tenant} AND task_id=${parentId}`;
    await this.notify(tenant,parentId,parent.book_id,'queued',parent.principal,tx);
  }

  async start(){
    if(this.started)return;
    this.started=true;
    await this.cell.bus.subscribe({name:'orchestrator-wakeup',filter:[`kuber.${this.cell.cellId}.agent.OrchestratorTaskChanged.*`],handler:async()=>{this.wake();}});
    this.timer=setInterval(()=>this.wake(),2000);this.timer.unref();this.wake();
    // AGT-20 due-date triggers: start scheduled work that is due, once a minute and at startup.
    const tick=()=>{if(this.stopped)return;const d=new Date().toISOString().slice(0,10);void this.runSchedules(d).catch(()=>console.error('Scheduled agent work could not be started; retrying next minute'));void this.runTriggers(d).catch(()=>console.error('Policy-triggered agent work could not be started; retrying next minute'));void this.pumpNotifications().catch(()=>console.error('Notifications could not be prepared; retrying next minute'));};
    this.scheduleTimer=setInterval(tick,60_000);this.scheduleTimer.unref();tick();
  }

  wake(){if(this.started&&!this.stopped&&!this.pumping)void this.pump();}
  private async pump(){
    this.pumping=true;
    try{
      while(!this.stopped&&this.active.size<this.concurrency){
        const task=await this.claim();if(!task)break;
        const controller=new AbortController();this.active.set(task.row.task_id,controller);
        void this.execute(task,controller).catch(()=>console.error('Orchestrator execution could not be persisted'));
      }
    }catch(error){console.error('Orchestrator claim failed',error instanceof Error?error.name:'unknown');}
    finally{this.pumping=false;}
  }
  private async execute(task:ClaimedTask,controller:AbortController){
    const row=task.row;
    const tracker=new ProgressTracker(row.attempts);
    // Progress writes are coalesced: at most one in flight, at least PROGRESS_MS apart, the latest snapshot wins.
    let dirty=true,saving:Promise<unknown>|null=null,last=0,timer:ReturnType<typeof setTimeout>|undefined;
    const flush=()=>{
      if(saving||!dirty)return;
      dirty=false;last=Date.now();
      saving=this.saveProgress(task,structuredClone(tracker.state)).catch(()=>undefined).finally(()=>{saving=null;if(dirty)schedule();});
    };
    const schedule=()=>{if(timer||saving)return;const wait=Math.max(0,PROGRESS_MS-(Date.now()-last));timer=setTimeout(()=>{timer=undefined;flush();},wait);timer.unref?.();};
    const onProgress=(event:CopilotProgress)=>{tracker.apply(event);dirty=true;schedule();};
    flush();
    // Stop requests: this process learns of its own at once; other processes' requests arrive through the flag.
    let stopFlag=false;
    const stopRequested=()=>stopFlag||this.stops.has(row.task_id);
    const stopWatch=setInterval(()=>{
      void this.cell.store.systemTx(tx=>tx<{stop_requested:boolean}[]>`SELECT stop_requested FROM agent.orchestrator_tasks WHERE tenant_id=${row.tenant_id} AND task_id=${row.task_id} AND run_token=${row.run_token}`)
        .then(rows=>{if(rows[0]?.stop_requested)stopFlag=true;}).catch(()=>undefined);
    },2000);stopWatch.unref?.();
    const heartbeat=setInterval(()=>{
      void this.cell.store.systemTx(tx=>tx`UPDATE agent.orchestrator_tasks SET lease_until=now()+interval '90 seconds' WHERE tenant_id=${row.tenant_id} AND task_id=${row.task_id} AND status='running' AND run_token=${row.run_token} AND lease_until>now() RETURNING task_id`)
        .then(rows=>{if(!rows.length)controller.abort();}).catch(()=>controller.abort());
    },20000);
    try{
      const thread=new TaskThread(this.cell),threadId=row.parent_id??row.task_id;
      // A subtask reads its parent's thread only through the parent; the top-level task reads its own.
      const messages=row.parent_id?undefined:()=>thread.take(row.tenant_id,threadId,row.attempts);
      const result=await this.run(task,controller.signal,onProgress,{...(task.resume?{resume:task.resume}:{}),stopRequested,canSpawn:(row.depth??0)===0,...(messages?{messages}:{}),retry:row.attempts>1&&!task.resume});
      if(timer){clearTimeout(timer);timer=undefined;}
      await saving;
      if(!controller.signal.aborted)await this.finish(task,result,tracker);
    }catch(error){
      if(timer){clearTimeout(timer);timer=undefined;}
      await saving;
      tracker.fail(error);
      console.error(`Orchestrator task ${row.task_id} attempt ${row.attempts} stopped: ${tracker.state.error}`);
      const sealed=(await this.cell.store.keys(row.tenant_id)).sealJson(tracker.state,context(row.task_id,'progress'));
      const keys=await this.cell.store.keys(row.tenant_id);
      await this.cell.store.systemTx(async tx=>{
        const stopped=await tx`UPDATE agent.orchestrator_tasks SET status='blocked',holds_project=false,progress=${sealed},progress_at=now(),lease_until=NULL,run_token=NULL,updated_at=now() WHERE tenant_id=${row.tenant_id} AND task_id=${row.task_id} AND run_token=${row.run_token} RETURNING task_id`;
        if(stopped.length)await this.keepRound(tx,row,'blocked',sealed);
        if(row.parent_id)await this.resumeParent(tx,keys,row.tenant_id,row.parent_id);
      });
    }finally{clearInterval(heartbeat);clearInterval(stopWatch);if(timer)clearTimeout(timer);this.active.delete(row.task_id);this.stops.delete(row.task_id);this.wake();}
  }
  health(){return {enabled:this.started&&!this.stopped,active:this.active.size,concurrency:this.concurrency};}
  /** Create the tasks of every schedule due on or before `today` (idempotent per schedule and due date). */
  runSchedules(today:string){return new Schedules(this.cell).runDue(this,today);}
  /** AGT-23: create the tasks of every policy trigger that is due or whose bank statement arrived (idempotent per period or statement). */
  runTriggers(today:string){return new Triggers(this.cell).runDue(this,today);}
  /** AGT-28: turn new task, hand-off and change events into notifications. */
  pumpNotifications(){return new Notifications(this.cell).pump();}
  stop(){this.stopped=true;if(this.timer)clearInterval(this.timer);if(this.scheduleTimer)clearInterval(this.scheduleTimer);for(const controller of this.active.values())controller.abort();}
}
