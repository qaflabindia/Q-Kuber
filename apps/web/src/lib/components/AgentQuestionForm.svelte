<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
 // A waiting task's question with an answer box and one-tap options (AGT-17). Posts to the Orchestrator's decide action.
 import {enhance} from '$app/forms';
 import type {AgentQuestion} from '$lib/server/api';
 let {question,taskId,action='/orchestrator?/decide',onanswered}:{question:AgentQuestion;taskId:string;action?:string;onanswered?:()=>void}=$props();
 let answer=$state('');
 let busy=$state(false);
</script>
<form class="agent-question" method="POST" {action} use:enhance={()=>{busy=true;return async({result,update})=>{busy=false;await update({reset:false});if(result.type==='success'){answer='';onanswered?.();}};}}>
 <input type="hidden" name="id" value={taskId}/><input type="hidden" name="action" value="answer"/>
 <p class="q"><strong>{t("Q-Kuber asks:")}</strong> {question.question}</p>
 {#if question.why}<p class="why">{question.why}</p>{/if}
 {#if question.options?.length}
  <div class="options">{#each question.options as option}<button class="btn" name="choice" value={option} disabled={busy}>{option}</button>{/each}</div>
 {/if}
 <label class="sr" for={`answer-${taskId}`}>{t("Your answer")}</label>
 <div class="row"><input id={`answer-${taskId}`} name="answer" bind:value={answer} maxlength="2000" placeholder={question.options?.length?'Or type a different answer':'Type your answer'}/><button class="btn primary" disabled={busy||!answer.trim()}>{t("Answer")}</button></div>
</form>
<style>
 .agent-question{margin-top:12px;padding:12px;border:1px solid var(--accent,#8a5a1c);border-radius:8px}.q{margin:0 0 6px}.why{font-size:12px;color:var(--muted);margin:0 0 8px}
 .options,.row{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}.row input{flex:1;min-width:0}.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
</style>
