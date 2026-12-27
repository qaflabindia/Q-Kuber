<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
 // The agent's task brief and step plan (AGT-17), as the person sees it on a task card and in chat.
 import type {AgentPlan} from '$lib/server/api';
 let {plan,open=true}:{plan:AgentPlan;open?:boolean}=$props();
 const done=$derived(plan.steps.filter(step=>step.status==='done').length);
 const mark={pending:'○',in_progress:'◐',done:'✓',skipped:'–',blocked:'!'} as const;
 const words={pending:'not started',in_progress:'in progress',done:'done',skipped:'skipped',blocked:'blocked'} as const;
</script>
<details class="agent-plan" {open}>
 <summary><strong>{t("Plan")}</strong> · {done} of {plan.steps.length} steps done</summary>
 <p class="objective">{plan.objective}</p>
 <ol class="steps">
  {#each plan.steps as step}
   <li class={step.status}><span class="mark" aria-hidden="true">{mark[step.status]}</span> {step.title}<span class="sr"> ({words[step.status]})</span></li>
  {/each}
 </ol>
 {#if plan.deliverables.length}<p class="meta"><strong>{t("Deliverables:")}</strong> {plan.deliverables.join('; ')}</p>{/if}
 {#if plan.doneChecks.length}<p class="meta"><strong>{t("Done when:")}</strong> {plan.doneChecks.join('; ')}</p>{/if}
 {#if plan.assumptions.length}<p class="meta"><strong>{t("Assumptions:")}</strong> {plan.assumptions.join('; ')}</p>{/if}
</details>
<style>
 .agent-plan{font-size:13px;margin-top:10px}.objective{margin:6px 0;font-weight:600}
 .steps{list-style:none;padding:0;margin:6px 0}.steps li{padding:2px 0}.mark{display:inline-block;width:1.2em;color:var(--muted)}
 .steps .done{color:var(--muted)}.steps .done .mark{color:#2f8f5b}.steps .in_progress .mark{color:var(--accent,#8a5a1c)}.steps .blocked,.steps .blocked .mark{color:#b23b2e}
 .meta{font-size:12px;color:var(--muted);margin:4px 0}.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
</style>
