<script lang="ts">
  import Answer from "./Answer.svelte";
  import { useT } from "$lib/i18n";
  const t = useT();
 // AGT-36: one Orchestrator task beside the conversation: live progress, its plan, a question it is waiting on, the
 // result, and the task's thread to steer it. The same task as on the Orchestrator board, in the chat's own window.
 import {enhance} from '$app/forms';
 import TaskThread from '$lib/components/TaskThread.svelte';
 import AgentPlanView from '$lib/components/AgentPlanView.svelte';
 import AgentQuestionForm from '$lib/components/AgentQuestionForm.svelte';
 import PlanCard from '$lib/components/PlanCard.svelte';
 import type {OrchestratorTask} from '$lib/server/api';
 let {task,now,reason='',onchanged}:{task:OrchestratorTask;now:number;reason?:string;onchanged?:()=>void}=$props();
 const LABEL:Record<string,string>={not_started:'Yet to begin',queued:'Queued',running:'In progress',waiting:'Waiting for your answer',blocked:'Needs attention',completed:'Completed',failed:'Failed',cancelled:'Cancelled'};
 const clock=(ms:number)=>{const total=Math.max(0,Math.round(ms/1000)),m=Math.floor(total/60),s=total%60;return m>=60?`${Math.floor(m/60)}h ${m%60}m`:m?`${m}m ${String(s).padStart(2,'0')}s`:`${s}s`;};
 const time=(iso:string)=>new Date(iso).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'});
 const p=$derived(task.progress);
 const decide=()=>async({update}:{update:(o?:{reset?:boolean;invalidateAll?:boolean})=>Promise<void>})=>{await update({reset:false,invalidateAll:false});onchanged?.();};
</script>
<article class="task" aria-live={task.status==='running'?'polite':'off'}>
 <header>
  <span class="state {task.status}">{#if task.status==='running'}<span class="pulse" aria-hidden="true"></span>{/if}{LABEL[task.status]??task.status}</span>
  <h2>{task.goal}</h2>
  {#if reason}<p class="why">{reason}</p>{/if}
  <p class="meta">{task.mode==='administration'?'Development':'Finance'} · attempt {task.attempts} · updated {time(task.updatedAt)} · <a href="/orchestrator">{t("All tasks")}</a></p>
 </header>
 {#if task.status==='waiting'&&task.question}<AgentQuestionForm question={task.question} taskId={task.id} onanswered={onchanged}/>{/if}
 {#if task.plan}<AgentPlanView plan={task.plan} open={task.status==='running'||task.status==='waiting'}/>{/if}
 {#if p}
  <section class="progress">
   <p class="now"><strong>{task.status==='running'?'Now':'Last step'}:</strong> {p.current}</p>
   <p class="meta">Step {p.step} · {task.status==='running'?'running for':'took'} {clock((p.finishedAt?Date.parse(p.finishedAt):now)-Date.parse(p.startedAt))}{#if task.status==='running'&&p.deadline} · time limit in {clock(Date.parse(p.deadline)-now)}{/if}</p>
   <ul class="counts"><li><strong>{p.counts.tools}</strong> tool calls</li><li class:bad={p.counts.failed>0}><strong>{p.counts.failed}</strong> failed</li><li><strong>{p.counts.writes}</strong> for approval</li>{#if p.counts.files}<li><strong>{p.counts.files}</strong> files</li>{/if}</ul>
   {#if p.error}<p class="error" role="alert">{p.error}</p>{/if}
   {#if p.outcome}<p class:error={task.status!=='completed'} class="outcome">{p.outcome}</p>{/if}
   {#if p.check}<p class="outcome" class:error={p.check.verdict==='fail'}>Independent check {p.check.verdict==='pass'?'passed':'did not pass'}{#if p.check.note} · {p.check.note}{/if}</p>{#if p.check.findings.length}<ul class="findings">{#each p.check.findings as f}<li>{f}</li>{/each}</ul>{/if}{/if}
   {#if p.log.length}<details open={task.status==='running'}><summary>Activity ({p.log.length})</summary><ol class="log">{#each [...p.log].reverse() as line}<li class={line.level}><time>{time(line.at)}</time> {line.text}</li>{/each}</ol></details>{/if}
  </section>
 {:else if task.status==='queued'}
  <p class="meta">{t("Waiting for a worker. It starts as soon as there is room; you can keep chatting.")}</p>
 {/if}
 {#if task.result}
  <section class="result"><h3>{t("Result")}</h3><div class="reply"><Answer text={task.result.reply} /></div>
   {#each task.result.cards??[] as c (c.planId+c.op)}<PlanCard plan={c}/>{/each}
  </section>
 {/if}
 <div class="actions">
  {#if task.status==='running'}
   {#if task.stopRequested}<p class="meta">{t("Stopping after the current step. A tool already running is never cut off.")}</p>
   {:else}<form method="POST" action="/orchestrator?/decide" use:enhance={decide}><input type="hidden" name="id" value={task.id}/><button class="btn quiet sm" name="action" value="stop">{t("Stop after this step")}</button></form>{/if}
  {:else if !['completed','cancelled'].includes(task.status)}
   <form method="POST" action="/orchestrator?/decide" use:enhance={decide}><input type="hidden" name="id" value={task.id}/>
    {#if ['blocked','failed'].includes(task.status)&&!task.result?.effectUncertain}<button class="btn sm" name="action" value="retry">{t("Retry after review")}</button>{/if}
    <button class="btn quiet sm" name="action" value="cancel">{t("Cancel")}</button>
   </form>
  {/if}
 </div>
 {#if !task.parentId}<TaskThread taskId={task.id} status={task.status} action="/orchestrator?/message" startOpen/>{/if}
</article>
<style>
 .task{display:grid;gap:14px}
 header h2{font-size:17px;margin:6px 0 4px;line-height:1.35;overflow-wrap:anywhere}
 .why{margin:0 0 4px;font-size:13px;color:var(--text-2)}
 .meta{margin:0;font-size:12px;color:var(--text-3)}
 .state{display:inline-flex;align-items:center;gap:6px;font-size:11px;letter-spacing:.08em;text-transform:uppercase;border:1px solid var(--line);border-radius:999px;padding:2px 9px;color:var(--text-2)}
 .state.running,.state.waiting{border-color:var(--brass);color:var(--brass-2)}
 .state.completed{color:var(--sage)}.state.blocked,.state.failed{color:var(--clay)}
 .pulse{width:7px;height:7px;border-radius:50%;background:var(--sage);animation:pulse 1.4s ease-in-out infinite}@keyframes pulse{50%{opacity:.25}}
 @media (prefers-reduced-motion:reduce){.pulse{animation:none}}
 .progress{border-top:1px solid var(--line);padding-top:12px;display:grid;gap:6px}
 .now{margin:0;font-size:14px}

 .counts{display:flex;flex-wrap:wrap;gap:4px 12px;list-style:none;padding:0;margin:0;font-size:12px;color:var(--text-3)}.counts strong{color:var(--text)}.counts .bad strong,.error{color:var(--clay)}
 .outcome{margin:0;font-size:13px}.findings{font-size:12px;margin:0;padding-left:18px}
 .log{list-style:none;padding:0;margin:6px 0 0;max-height:220px;overflow:auto;font-size:12px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}.log li{padding:2px 0;border-bottom:1px dashed var(--line)}.log time{color:var(--text-3);margin-right:6px}.log .ok::before{content:'✓ ';color:var(--sage)}.log .error::before{content:'✕ '}
 .result h3{font-size:14px;margin:0 0 6px}.reply{margin:0 0 10px;font-family:var(--serif);font-size:16px;color:var(--text-2)}
 .actions form{display:flex;gap:8px}
</style>
