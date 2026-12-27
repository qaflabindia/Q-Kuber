<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
 // The approval inbox (AGT-19): plans for you to approve, hand-offs to your role, what waits for others, and what Q-Kuber remembers.
 import {enhance} from '$app/forms';
 import PlanCard from '$lib/components/PlanCard.svelte';
 import type {PageData,ActionData} from './$types';
 let {data,form}:{data:PageData;form:ActionData}=$props();
 const box=$derived(data.inbox);
 const when=(iso:string)=>new Date(iso).toLocaleString([], {dateStyle:'medium',timeStyle:'short'});
 const who=(principal:string)=>principal.slice(principal.indexOf(':')+1)||principal;
 const roleName:Record<string,string>={superuser:'Superuser',admin:'Admin',system_owner:'System Owner',controller:'Controller',treasurer:'Treasurer',staff:'Accounts staff',auditor:'Auditor'};
</script>
<svelte:head><title>{t("Inbox · Q-Kuber")}</title></svelte:head>
<section class="block">
 <p class="eyebrow">{t("YOUR WORK")}</p><h1>{t("Inbox")}</h1>
 <p class="faint">{t("Plans waiting for your approval, work handed to your role, and what Q-Kuber remembers for you in this book.")}{#if box.tasksWaiting} You have <a href="/orchestrator">{box.tasksWaiting} agent task{box.tasksWaiting===1?'':'s'} waiting for your answer</a>.{/if}</p>
 {#if form?.message}<p role={form.saved?'status':'alert'} class:error={!form.saved}>{form.message}</p>{/if}
</section>

{#if data.notifications}
<section class="block" aria-labelledby="notes">
 <h2 id="notes">Notifications <span class="count">{data.notifications.unread}</span></h2>
 {#if !data.notifications.items.length}<p class="empty">{t("No notifications yet. Q-Kuber tells you here when a task asks you something, when plans wait for your approval, and when work is handed to your role.")}</p>{/if}
 {#if data.notifications.unread>1}<form method="POST" action="?/read" use:enhance class="inline"><input type="hidden" name="id" value="all"/><button class="link">{t("Mark all read")}</button></form>{/if}
 <ul class="list notes">
  {#each data.notifications.items as n (n.id)}
   <li class:unread={!n.read}>
    <a href={n.href}><strong>{n.title}</strong></a>{#if n.detail} · <span class="detail">{n.detail}</span>{/if}
    <span class="meta"> · {when(n.createdAt)}</span>
    {#if !n.read}<form method="POST" action="?/read" use:enhance class="inline"><input type="hidden" name="id" value={n.id}/><button class="link">{t("Mark read")}</button></form>{/if}
   </li>
  {/each}
 </ul>
</section>
{/if}

<section class="block" aria-labelledby="for-you">
 <h2 id="for-you">For you to approve <span class="count">{box.forYou.length}</span></h2>
 {#if !box.forYou.length}<p class="empty">{t("Nothing waits for your approval.")}</p>{/if}
 {#each box.forYou as item (item.planId)}
  <div class="item">
   <p class="meta">Prepared {item.preparedByAgent?'by Q-Kuber for':'by'} {who(item.preparedBy)} · {when(item.createdAt)}</p>
   {#if item.plan}<PlanCard plan={item.plan} compact />{:else}<p><strong>{item.title}</strong> {item.summary}</p>{/if}
  </div>
 {/each}
</section>

<section class="block" aria-labelledby="handoffs">
 <h2 id="handoffs">Handed to your role <span class="count">{box.handOffs.toMe.length}</span></h2>
 {#if !box.handOffs.toMe.length}<p class="empty">{t("No open hand-offs.")}</p>{/if}
 {#each box.handOffs.toMe as h (h.id)}
  {@const ins=data.installs.find(i=>i.handOffId===h.id&&i.status==='requested')}
  <article class="panel item">
   <p class="meta">{h.kind==='capability'?'Capability request':'Hand-off'} from {who(h.from)} via Q-Kuber · {when(h.createdAt)}</p>
   <p><strong>{h.title}</strong></p>
   {#if h.detail}<p class="detail">{h.detail}</p>{/if}
   {#if h.planIds.length}<p class="meta">Plans: {h.planIds.join(', ')}</p>{/if}
   {#if h.taskId}<p class="meta"><a href={`/orchestrator/follow/${h.taskId}`}>{t("Open the task's thread")}</a> to talk to Q-Kuber and {who(h.from)} about it.</p>{/if}
   {#if ins}
   <form method="POST" action="?/install" use:enhance class="row">
    <input type="hidden" name="id" value={ins.id}/>
    <span class="meta">{ins.kind==='skill'?`Skill content ${ins.version.slice(0,12)}`:`Connector ${ins.ref}, credential version ${ins.version}${ins.endpoint?` (${ins.endpoint})`:''}`}. Installing applies this exact version; if it changed since, Q-Kuber must ask again.</span>
    {#if ins.kind==='skill'}<label class="sr" for={`mode-${ins.id}`}>{t("Mode")}</label><select id={`mode-${ins.id}`} name="mode"><option value="auto">{t("Auto: Q-Kuber may load it")}</option><option value="approve">{t("Approve: each use waits for an Admin")}</option></select>{/if}
    <label class="sr" for={`inote-${ins.id}`}>{t("Note")}</label><input id={`inote-${ins.id}`} name="note" maxlength="300" placeholder={t("Note (optional)")}/>
    <button class="btn primary" name="action" value="install">{t("Install this version")}</button><button class="btn quiet" name="action" value="decline">{t("Decline")}</button>
   </form>
   {:else}
   <form method="POST" action="?/handoff" use:enhance class="row">
    <input type="hidden" name="id" value={h.id}/>
    <label class="sr" for={`note-${h.id}`}>{t("Note")}</label><input id={`note-${h.id}`} name="note" maxlength="500" placeholder={t("Note (optional)")}/>
    <button class="btn primary" name="status" value="done">{t("Mark done")}</button><button class="btn quiet" name="status" value="declined">{t("Decline")}</button>
   </form>
   {/if}
  </article>
 {/each}
</section>

<section class="block" aria-labelledby="others">
 <h2 id="others">Waiting for someone else <span class="count">{box.yours.length+box.handOffs.fromMe.filter(h=>h.status==='open').length}</span></h2>
 {#if !box.yours.length&&!box.handOffs.fromMe.some(h=>h.status==='open')}<p class="empty">{t("Nothing you prepared is waiting.")}</p>{/if}
 <ul class="list">
  {#each box.yours as item (item.planId)}<li><strong>{item.title}</strong> · {item.preparedByAgent?'prepared by Q-Kuber for you':'prepared by you'}; another person approves it.</li>{/each}
  {#each box.handOffs.fromMe.filter(h=>h.status==='open') as h (h.id)}
   <li><strong>{h.title}</strong> · handed to {roleName[h.toRole]??h.toRole}
    <form method="POST" action="?/handoff" use:enhance class="inline"><input type="hidden" name="id" value={h.id}/><button class="link" name="status" value="declined">{t("Withdraw")}</button></form></li>
  {/each}
 </ul>
 {#if box.handOffs.fromMe.some(h=>h.status!=='open')}
  <details><summary>{t("Closed hand-offs")}</summary><ul class="list">{#each box.handOffs.fromMe.filter(h=>h.status!=='open') as h (h.id)}<li>{h.title} · {h.status} by {h.decidedBy?who(h.decidedBy):'—'}{h.decision?`: ${h.decision}`:''}</li>{/each}</ul></details>
 {/if}
 {#if box.notYours.length}
  <details><summary>Other plans waiting ({box.notYours.length}) that you may not approve</summary>
   <ul class="list">{#each box.notYours as item (item.planId)}<li><strong>{item.title}</strong> · {item.reason}</li>{/each}</ul>
  </details>
 {/if}
</section>

<section class="block" aria-labelledby="memory">
 <h2 id="memory">What Q-Kuber remembers <span class="count">{box.memory.length}</span></h2>
 <p class="faint">{t("Q-Kuber keeps short facts you tell it between tasks. Yours are private to you. Book memory applies to everyone in the book once someone who approves plans confirms it. Q-Kuber checks remembered facts against the books before relying on them.")}</p>
 {#if !box.memory.length}<p class="empty">{t("Nothing remembered yet. Tell Q-Kuber a lasting preference in chat and it will offer to keep it.")}</p>{/if}
 <ul class="list memory">
  {#each box.memory as m (m.id)}
   <li>
    <span class="tag" class:proposed={m.status==='proposed'}>{m.scope==='book'?(m.status==='proposed'?'Book · awaiting confirmation':'Book'):'Yours'}</span>
    {m.text} <span class="meta">· {when(m.createdAt)}{m.confirmedBy?` · confirmed by ${who(m.confirmedBy)}`:''}</span>
    <form method="POST" action="?/memory" use:enhance class="inline"><input type="hidden" name="id" value={m.id}/>
     {#if m.status==='proposed'&&box.mayConfirmMemory}<button class="link" name="action" value="confirm">{t("Confirm")}</button>{/if}
     {#if m.scope==='person'||box.mayConfirmMemory||m.status==='proposed'}<button class="link" name="action" value="forget">{t("Forget")}</button>{/if}
    </form>
   </li>
  {/each}
 </ul>
</section>
<style>
 .eyebrow{font-size:11px;letter-spacing:.14em;color:var(--muted)}h1{margin:0 0 6px}h2{font-size:17px;display:flex;gap:8px;align-items:baseline}.count{font-size:13px;color:var(--muted)}
 .item{margin:10px 0 16px;padding:14px}.meta,.empty{font-size:12px;color:var(--muted)}.detail{white-space:pre-wrap}.row{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}.row input{flex:1;min-width:160px}
 .list{padding-left:18px}.list li{margin:6px 0;overflow-wrap:anywhere}.inline{display:inline}.link{background:none;border:0;padding:0 4px;color:var(--accent,#8a5a1c);cursor:pointer;text-decoration:underline;font:inherit;font-size:13px}
 .tag{display:inline-block;font-size:11px;padding:1px 7px;border-radius:9px;background:var(--line,#eee);margin-right:6px}.tag.proposed{background:#f6e7c8;color:#7a5512}.error{color:#b23b2e}
 .sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
 .notes{list-style:none;padding-left:0}.notes li{padding:6px 10px;border-left:3px solid transparent}.notes li.unread{border-left-color:var(--brass-ink);background:var(--sage-wash)}
</style>
