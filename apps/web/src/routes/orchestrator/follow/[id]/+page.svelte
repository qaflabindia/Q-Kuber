<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
 import TaskThread from '$lib/components/TaskThread.svelte';
 let {data,form}=$props();
 const owner=$derived(data.thread.owner.slice(data.thread.owner.indexOf(':')+1));
</script>
<svelte:head><title>{t("Task thread · Q-Kuber")}</title></svelte:head>
<section class="block">
 <p class="eyebrow">{t("TASK THREAD")}</p><h1>{data.thread.goal.split('\n')[0]}</h1>
 <p class="faint">{data.thread.owner===data.viewer?'Your task':`${owner}'s task`} · {data.thread.status.replace('_',' ')}. Your message reaches Q-Kuber at its next step, or when the task runs again; what Q-Kuber may do is still {data.thread.owner===data.viewer?'your':`${owner}'s`} request and role.</p>
 {#if form?.message}<p role={form.saved?'status':'alert'}>{form.message}</p>{/if}
 <TaskThread taskId={data.id} status={data.thread.status} isOwner={data.thread.owner===data.viewer} initial={data.thread} action="?/message"/>
 <p><a href="/inbox">{t("Back to the inbox")}</a></p>
</section>
