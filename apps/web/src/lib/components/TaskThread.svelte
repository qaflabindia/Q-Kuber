<script lang="ts">
  import Answer from "./Answer.svelte";
  import { useT } from "$lib/i18n";
  const t = useT();
 // AGT-29: the shared task thread on a task card. People and Q-Kuber talk on the task; a message waits for
 // Q-Kuber's next step (or the next run), and the owner's message on a waiting task is the answer.
 import {enhance} from '$app/forms';
 import type {TaskThreadView} from '$lib/server/api';
 let {taskId,status,isOwner=true,initial=null,action='?/message',startOpen=false}:{taskId:string;status:string;isOwner?:boolean;initial?:TaskThreadView|null;action?:string;startOpen?:boolean}=$props();
 // svelte-ignore state_referenced_locally
 let view=$state<TaskThreadView|null>(initial),failed=$state(''),open=$state(!!initial||startOpen),text=$state('');
 const who=(p:string)=>p==='agent:kuber'?'Q-Kuber':p.slice(p.indexOf(':')+1)||p;
 const when=(iso:string)=>new Date(iso).toLocaleString([], {dateStyle:'medium',timeStyle:'short'});
 async function load(){
  try{const r=await fetch(`/orchestrator/thread/${encodeURIComponent(taskId)}`);if(!r.ok)throw new Error(await r.text());view=await r.json();failed='';}
  catch{failed='The thread could not be loaded.';}
 }
 $effect(()=>{if(open){void status;void load();}});
 const active=$derived(!['completed','cancelled'].includes(status));
</script>
<details class="thread" bind:open>
 <summary>Thread{view?` (${view.messages.length})`:''}</summary>
 {#if failed}<p class="meta" role="alert">{failed}</p>{/if}
 {#if view}
  {#if !view.messages.length}<p class="meta">{t("No messages yet. Write to Q-Kuber or to the people on this task.")}</p>{/if}
  <ol class="msgs">
   {#each view.messages as m (m.seq)}
    <li class:agent={m.kind==='agent'}><span class="who">{who(m.author)}</span> <time>{when(m.at)}</time>
     <div><Answer text={m.text} /></div>
     {#if m.kind==='person'}<span class="meta">{m.readOnAttempt?`Q-Kuber read this on attempt ${m.readOnAttempt}`:active?'Q-Kuber reads this at its next step':'Not read: the task had ended'}</span>{/if}
    </li>
   {/each}
  </ol>
 {/if}
 <form method="POST" {action} use:enhance={()=>async({update})=>{await update({reset:false});text='';await load();}}>
  <input type="hidden" name="id" value={taskId}/>
  <label class="sr" for={`msg-${taskId}`}>{t("Message on this task")}</label>
  <textarea id={`msg-${taskId}`} name="text" rows="2" maxlength="2000" bind:value={text} placeholder={status==='waiting'&&isOwner?'Your message is sent as your answer':'Write to Q-Kuber or the people on this task'}></textarea>
  <button class="btn sm" disabled={!text.trim()}>{t("Send")}</button>
 </form>
</details>
<style>
 .thread{margin-top:8px;font-size:13px}.msgs{list-style:none;padding:0;margin:6px 0}.msgs li{padding:6px 8px;border-left:3px solid var(--line);margin:4px 0}
 .msgs li.agent{border-left-color:var(--sage);background:var(--sage-wash)}.msgs p{margin:2px 0;white-space:pre-wrap;overflow-wrap:anywhere}
 .who{font-weight:600}time,.meta{font-size:11.5px;color:var(--text-3)}textarea{width:100%;box-sizing:border-box;font:inherit;font-size:13px;margin:4px 0}
 .sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
</style>
