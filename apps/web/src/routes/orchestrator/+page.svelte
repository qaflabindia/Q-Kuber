<script lang="ts">
  import { useT } from "$lib/i18n";
  const tx = useT();
 import {enhance} from '$app/forms';
 import {invalidateAll} from '$app/navigation';
 import {onMount} from 'svelte';
 import TaskThread from '$lib/components/TaskThread.svelte';
 import AgentPlanView from '$lib/components/AgentPlanView.svelte';
 import AgentQuestionForm from '$lib/components/AgentQuestionForm.svelte';
 import AgentChangeReview from '$lib/components/AgentChangeReview.svelte';
 import type {PageData,ActionData} from './$types';
 let {data,form}:{data:PageData;form:ActionData}=$props();
 let requestId=$state('');
 let refreshing=false;
 let now=$state(Date.now());
 // Changes whose task is not on this board (another operator's task, or proposed outside a task) are listed under the board.
 const boardIds=$derived(new Set(data.board.tasks.map(t=>t.id)));
 const looseChanges=$derived((data.changes??[]).filter(c=>!c.taskId||!boardIds.has(c.taskId)));
 const running=$derived(data.board.tasks.some(task=>task.status==='running'||task.status==='queued'));
 const clock=(ms:number)=>{const total=Math.max(0,Math.round(ms/1000)),m=Math.floor(total/60),s=total%60;return m>=60?`${Math.floor(m/60)}h ${m%60}m`:m?`${m}m ${String(s).padStart(2,'0')}s`:`${s}s`;};
 const time=(iso:string)=>new Date(iso).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'});
 const ago=(iso:string|null)=>iso?clock(now-Date.parse(iso))+' ago':'not yet';
 const states=[['not_started','Yet to begin'],['queued','Queued'],['running','In progress'],['waiting','Waiting for your answer'],['blocked','Needs attention'],['completed','Completed'],['failed','Failed'],['cancelled','Cancelled']];
 // Every state is counted in the strip above the board; only states that hold tasks take a column, so a lone task
 // gets the page's width instead of one narrow column beside seven empty ones.
 const lanes=$derived(states.map(([state,label])=>({state,label,tasks:data.board.tasks.filter(task=>task.status===state)})));
 const shown=$derived(lanes.filter(lane=>lane.tasks.length));
 onMount(()=>{
  requestId=crypto.randomUUID();
  // Refresh every 2 s while work is queued or running, every 5 s otherwise; tick the clocks every second.
  let last=0;
  const timer=setInterval(async()=>{now=Date.now();if(refreshing||document.hidden||now-last<(running?2000:5000))return;refreshing=true;last=now;try{await invalidateAll();}finally{refreshing=false;}},1000);
  return ()=>clearInterval(timer);
 });
</script>
<svelte:head><title>{tx("Orchestrator · Q-Kuber")}</title></svelte:head>
<section class="block">
 <div class="intro"><div><p class="eyebrow">{tx("WORK MANAGEMENT")}</p><h1>{tx("Orchestrator")}</h1><p>{tx("Track your tasks across this book. Work continues when you leave this page.")}</p></div><a class="btn" href="/agent">{tx("Open Q-Kuber chat")}</a></div>
 <p class:unavailable={!data.board.workerEnabled} class="status" role="status">{data.board.workerEnabled?'Workers are enabled':'Workers are unavailable'} · PostgreSQL task queue · NATS JetStream · up to {data.board.concurrency} workers per process</p>
 <form method="POST" action="?/create" use:enhance={()=>async({result,update})=>{await update();if(result.type==='success')requestId=crypto.randomUUID();}} class="panel compose">
  <input type="hidden" name="requestId" value={requestId}/>
  <label for="goal">{tx("What should Q-Kuber accomplish?")}</label><textarea id="goal" name="goal" required maxlength="2000" placeholder={tx("Describe the outcome and how it should be verified")}></textarea>
  <div class="controls"><label>{tx("Project")} <input name="project" placeholder={tx("New project by default")} pattern={"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}"}/></label><label>{tx("Mode")} <select name="mode"><option value="auto">{tx("Automatic")}</option><option value="finance">{tx("Finance")}</option><option value="administration">{tx("Development")}</option></select></label><label class="check"><input type="checkbox" name="start" checked/> {tx("Queue now")}</label><button class="btn primary" disabled={!requestId}>{tx("Add task")}</button></div>
 </form>
 {#if form?.message}<p role="alert">{form.message}</p>{/if}
</section>
<nav class="states" aria-label={tx("Tasks by state")}>
 <ul>{#each lanes as lane (lane.state)}<li class:none={!lane.tasks.length}>{#if lane.tasks.length}<a href={`#lane-${lane.state}`}>{lane.label} <strong>{lane.tasks.length}</strong></a>{:else}{lane.label} <strong>0</strong>{/if}</li>{/each}</ul>
</nav>
{#if !shown.length}<p class="empty board-empty">{tx("No tasks yet. Describe the outcome above and Q-Kuber works on it here.")}</p>{/if}
<div class="board" class:single={shown.length===1}>
 {#each shown as {state,label,tasks} (state)}
  <section class="lane" id={`lane-${state}`} aria-label={label}><h2>{label} <span>{tasks.length}</span></h2>
   <div class="cards">
   {#each tasks as task (task.id)}
    {@const p=task.progress}
    <article class="panel task" class:live={task.status==='running'} class:asking={task.status==='waiting'}><p class="goal">{task.goal}</p><p class="meta">{task.project} · {task.mode} · attempt {task.attempts}</p>{#if task.parentId}<p class="meta sub">Subtask of {data.board.tasks.find(t=>t.id===task.parentId)?.goal.slice(0,60)??'another task'}</p>{/if}{#if task.resources?.length}<p class="meta">Locks: {task.resources.join(', ')}</p>{/if}<p class="meta">Updated {new Date(task.updatedAt).toLocaleString()}</p>
     {#if task.status==='waiting'&&task.question}<AgentQuestionForm question={task.question} taskId={task.id} action="?/decide"/>{/if}
     {#if task.plan}<AgentPlanView plan={task.plan} open={task.status==='running'||task.status==='waiting'}/>{/if}
     {#if !task.parentId}<TaskThread taskId={task.id} status={task.status}/>{/if}
     {#if p}
      <div class="progress" aria-live={task.status==='running'?'polite':'off'}>
       <p class="now">{#if task.status==='running'}<span class="pulse" aria-hidden="true"></span>{/if}<strong>{task.status==='running'?'Now':'Last step'}:</strong> {p.current}</p>
       <p class="meta">Step {p.step} · {task.status==='running'?'running for':'took'} {clock((p.finishedAt?Date.parse(p.finishedAt):now)-Date.parse(p.startedAt))}{#if task.status==='running'&&p.deadline} · time limit in {clock(Date.parse(p.deadline)-now)}{/if}</p>
       <ul class="counts">
        <li><strong>{p.counts.tools}</strong> tool calls</li>
        <li class:bad={p.counts.failed>0}><strong>{p.counts.failed}</strong> failed</li>
        <li><strong>{p.counts.writes}</strong> entries / plans for approval</li>
        {#if p.counts.files}<li><strong>{p.counts.files}</strong> files written</li>{/if}
       </ul>
       {#if task.status==='running'}<p class="meta">Last activity {ago(task.progressAt)} · worker lease {task.leaseUntil&&Date.parse(task.leaseUntil)>now?'live':'expiring'}</p>{/if}
       {#if p.error}<p class="error" role="alert"><strong>{tx("Error:")}</strong> {p.error}</p>{/if}
       {#if p.outcome}<p class:error={task.status!=='completed'} class="outcome">{p.outcome}</p>{/if}
       {#if p.check}<p class="check" class:error={p.check.verdict==='fail'}><strong>{tx("Independent check:")}</strong> {p.check.verdict==='pass'?'passed':'did not pass'} ({p.check.by==='rules'?'rules':'rules and a separate model check'}){#if p.check.note}{' · '+p.check.note}{/if}</p>{#if p.check.findings.length}<ul class="findings">{#each p.check.findings as finding}<li>{finding}</li>{/each}</ul>{/if}{/if}
       {#if p.log.length}
        <details open={task.status==='running'}><summary>Activity ({p.log.length} recent)</summary>
         <ol class="log">{#each [...p.log].reverse() as line}<li class={line.level}><time>{time(line.at)}</time> {line.text}</li>{/each}</ol>
        </details>
       {/if}
      </div>
     {:else if task.status==='running'}
      <p class="meta">{tx("Started — waiting for the first activity report.")}</p>
     {/if}
     {#each (data.changes??[]).filter(c=>c.taskId===task.id) as change (change.id)}<AgentChangeReview {change} viewer={data.viewer}/>{/each}
     {#if task.status==='blocked'&&!task.result&&!p?.error}<p>{tx("Execution was interrupted (the worker stopped or lost its lease). Review the project and any running commands before retrying.")}</p>{/if}
     {#if task.result}<details><summary>{tx("Result and execution evidence")}</summary><p class="reply">{task.result.reply}</p><ul>{#each task.result.trace as step}<li>{step.tool} · {step.ok?'succeeded':'failed'}</li>{/each}</ul>{#if task.result.cards.some(card=>card.kind==='write')}<a href="/">{tx("Review prepared plans in Q-Kuber")}</a>{/if}</details>{/if}
     {#if task.status==='running'}
      <form method="POST" action="?/decide" use:enhance><input type="hidden" name="id" value={task.id}/><div class="actions">{#if task.stopRequested}<p class="meta">{tx("Stopping after the current step. A tool already running is never cut off.")}</p>{:else}<button class="btn quiet" name="action" value="stop">{tx("Stop after this step")}</button>{/if}</div></form>
     {/if}
     {#if !['running','completed','cancelled'].includes(task.status)}
      <form method="POST" action="?/decide" use:enhance><input type="hidden" name="id" value={task.id}/><div class="actions">{#if task.status==='not_started'}<button class="btn" name="action" value="start">{tx("Queue task")}</button>{/if}{#if ['blocked','failed'].includes(task.status) && !task.result?.effectUncertain}<button class="btn" name="action" value="retry">{tx("Retry after review")}</button>{/if}<button class="btn quiet" name="action" value="cancel">{tx("Cancel")}</button></div></form>
     {/if}
    </article>
   {/each}
   </div>
  </section>
 {/each}
</div>
{#if data.changes}
<section class="block" aria-labelledby="changes">
 <h2 id="changes" class="section">{tx("Code changes")}</h2>
 <p class="faint">{tx("Engineering changes Q-Kuber made in a sandbox project for an instance operator. Each shows its diff, the test run on exactly that tree and the release gate; another operator releases it with a passkey. Changes made in your own tasks also appear on the task card.")}</p>
 {#if !looseChanges.length}<p class="empty">{tx("No other code changes.")}</p>{/if}
 {#each looseChanges as change (change.id)}<article class="panel task"><AgentChangeReview {change} viewer={data.viewer}/></article>{/each}
</section>
{/if}
<section class="block schedules" aria-labelledby="scheduled">
 <h2 id="scheduled">{tx("Scheduled work")}</h2>
 <p class="faint">{tx("Work Q-Kuber starts on its own before a due date, for example GST working papers each month. Each run is a new task here, checked against your access at that time.")}</p>
 {#if data.schedules.length}
  <ul class="schedule-list">
   {#each data.schedules as sc (sc.id)}
    <li class:ended={sc.status!=='active'}><strong>{sc.goal}</strong>
     <span class="meta">{sc.cadence==='once'?`once, due ${sc.nextDue}`:sc.cadence==='weekly'?`weekly on ${['','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'][sc.day??0]}`:`monthly on ${sc.day===31?'the last day':`day ${sc.day}`}`}{sc.leadDays?`, ${sc.leadDays} day${sc.leadDays===1?'':'s'} early`:''} · {sc.status==='active'?`next run ${sc.nextRun} (due ${sc.nextDue})`:sc.status}{sc.lastRun?` · last due ${sc.lastRun}`:''}</span>
     {#if sc.lastError}<span class="error"> · Paused: {sc.lastError}</span>{/if}
     {#if sc.status!=='ended'}<form method="POST" action="?/scheduleDecide" use:enhance class="inline"><input type="hidden" name="id" value={sc.id}/>{#if sc.status==='active'}<button class="btn quiet" name="action" value="pause">{tx("Pause")}</button>{:else}<button class="btn quiet" name="action" value="resume">{tx("Resume")}</button>{/if}<button class="btn quiet" name="action" value="end">{tx("End")}</button></form>{/if}
    </li>
   {/each}
  </ul>
 {:else}<p class="empty">{tx("Nothing scheduled. Ask Q-Kuber in chat (\"prepare the GST working papers every month, 3 days before the 20th\") or add one here.")}</p>{/if}
 <details><summary>{tx("Add scheduled work")}</summary>
  <form method="POST" action="?/schedule" use:enhance class="panel compose">
   <label for="sgoal">{tx("What should Q-Kuber do each time?")}</label><textarea id="sgoal" name="goal" required maxlength="1500"></textarea>
   <div class="controls">
    <label>{tx("Repeat")} <select name="cadence"><option value="monthly">{tx("Monthly")}</option><option value="weekly">{tx("Weekly")}</option><option value="once">{tx("Once")}</option></select></label>
    <label>{tx("Day")} <input name="day" type="number" min="1" max="31" value="20" title={tx("Monthly: 1 to 28, or 31 for the last day. Weekly: 1 (Monday) to 7.")}/></label>
    <label>{tx("First due date")} <input name="due" type="date"/></label>
    <label>{tx("Days early")} <input name="leadDays" type="number" min="0" max="15" value="0"/></label>
    <label>{tx("Mode")} <select name="mode"><option value="finance">{tx("Finance")}</option><option value="administration">{tx("Development")}</option></select></label>
    <button class="btn primary">{tx("Schedule")}</button>
   </div>
  </form>
 </details>
</section>
<p class="faint">{tx("Shows up to 100 recent tasks, with active work first. Tasks in the same project run sequentially. Distinct projects can run concurrently. Interrupted work needs review before retry. A task that asks you a question waits here until you answer, then continues where it stopped.")}</p>
<style>
 .intro,.controls,.actions{display:flex;gap:16px;align-items:center;flex-wrap:wrap}.intro{justify-content:space-between}.eyebrow{font-size:11px;letter-spacing:.14em;color:var(--muted)}h1{margin:0}.compose{padding:20px;margin-top:20px}.compose>label{display:block;font-weight:600}.compose textarea{width:100%;min-height:100px;margin:10px 0 16px}.controls label{display:flex;gap:8px;align-items:center;flex:1 1 13rem;white-space:nowrap}.controls label.check{flex:none}.controls label>input:not([type=checkbox]),.controls label>select{flex:1;width:auto;min-width:0}.status{color:var(--muted)}.unavailable{color:#a76d21}.states ul{display:flex;flex-wrap:wrap;gap:8px;list-style:none;padding:0;margin:24px 0 0}.states li{font-size:13px;border:1px solid var(--line,#e6e0d6);border-radius:999px;padding:4px 12px;color:var(--muted)}.states li strong{margin-left:4px;color:var(--text,inherit)}.states li.none{opacity:.6}.states a{color:inherit;text-decoration:none}.states li:has(a):hover{border-color:var(--accent,#8a5a1c)}.board-empty{margin:20px 0}.block .task{margin-bottom:14px}
 .board{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,360px),1fr));gap:20px;margin:20px 0 24px;min-width:0}.lane{min-width:0;scroll-margin-top:16px}.cards{display:grid;gap:14px;min-width:0}.single .cards{grid-template-columns:repeat(auto-fit,minmax(min(100%,520px),1fr));align-items:start}.task>*{min-width:0}.reply,.outcome,.check,.now{max-width:80ch}.lane h2{font-size:16px;display:flex;justify-content:space-between}.lane h2 span{color:var(--muted)}.task{padding:18px;margin:0;min-width:0;overflow-wrap:anywhere}.goal{font-weight:600;white-space:pre-wrap}.meta,.empty{font-size:12px;color:var(--muted)}.reply{white-space:pre-wrap}.actions{gap:8px;margin-top:14px}details{font-size:13px;margin-top:12px}
 .task.live,.task.asking{border-color:var(--accent,#8a5a1c)}.progress{margin-top:12px;border-top:1px solid var(--line,#e6e0d6);padding-top:12px}.now{margin:0 0 8px;font-size:14px}.pulse{display:inline-block;width:8px;height:8px;border-radius:50%;background:#2f8f5b;margin-right:8px;animation:pulse 1.4s ease-in-out infinite}@keyframes pulse{50%{opacity:.25}}@media (prefers-reduced-motion:reduce){.pulse{animation:none}}
 .counts{display:flex;flex-wrap:wrap;gap:6px 14px;list-style:none;padding:0;margin:8px 0;font-size:12px;color:var(--muted)}.counts strong{color:var(--text,inherit)}.counts .bad strong,.error{color:#b23b2e}.outcome,.check{font-size:13px}.sub{color:var(--accent,#8a5a1c)}.schedule-list{padding-left:18px}.schedule-list li{margin:8px 0;overflow-wrap:anywhere}.schedule-list .ended{opacity:.65}.schedule-list .meta{display:block}.inline{display:inline-flex;gap:6px;margin-left:6px}.schedules h2,.section{font-size:17px}.findings{font-size:12px;margin:4px 0 0;padding-left:18px}
 .log{list-style:none;padding:0;margin:8px 0 0;max-height:240px;overflow:auto;font-size:12px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}.log li{padding:2px 0;overflow-wrap:anywhere;border-bottom:1px dashed var(--line,#eee)}.log time{color:var(--muted);margin-right:6px}.log .ok::before{content:'✓ ';color:#2f8f5b}.log .error{color:#b23b2e}.log .error::before{content:'✕ '}
</style>
