<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
 // FDE workbench (AGT-22): review one code change the agent proposed — the diff, the test run on the
 // reviewed tree and the release gate — and release it with a passkey, reject it or withdraw it.
 import {enhance} from '$app/forms';
 import {confirmWithPasskey} from '$lib/stepup';
 import type {AgentChange} from '$lib/server/api';
 let {change,viewer,action='?/change'}:{change:AgentChange;viewer:string;action?:string}=$props();
 let error=$state('');
 const who=(p:string)=>p.slice(p.indexOf(':')+1)||p;
 const lines=$derived(change.diff.split('\n'));
 const kind=(l:string)=>l.startsWith('+++')||l.startsWith('---')?'file':l.startsWith('@@')?'hunk':l.startsWith('+')?'add':l.startsWith('-')?'del':l.startsWith('diff ')?'head':'';
 const added=$derived(change.files.reduce((n,f)=>n+f.added,0)),removed=$derived(change.files.reduce((n,f)=>n+f.deleted,0));
 const testLabel={queued:'Waiting to run',running:'Running',succeeded:'Passed',failed:'Failed',unavailable:'Could not start'};
</script>
<section class="change" aria-label={`Code change: ${change.title}`}>
 <header>
  <p class="eyebrow">CODE CHANGE · {change.status==='proposed'?'FOR REVIEW':change.status.toUpperCase()}</p>
  <h3>{change.title}</h3>
  <p class="meta">Project {change.project} · prepared by Q-Kuber for {who(change.principal)} · {change.files.length} file{change.files.length===1?'':'s'}, <span class="add">+{added}</span> <span class="del">−{removed}</span> · base {change.baseCommit.slice(0,10)}</p>
 </header>
 <p class="summary">{change.summary}</p>

 <h4>{t("Release gate")}</h4>
 <ul class="gate">
  {#each change.gate as g (g.id)}<li class:ok={g.ok} class:bad={!g.ok}><span aria-hidden="true">{g.ok?'✓':'✕'}</span> <strong>{g.label}</strong> · {g.detail}</li>{/each}
 </ul>

 <details>
  <summary>Test run: {testLabel[change.test.state]}{change.test.exitCode!==null?` (exit ${change.test.exitCode})`:''}</summary>
  <pre class="cmd">$ {change.testCommand}</pre>
  {#if change.test.output}<pre class="out">{change.test.output}</pre>{/if}
 </details>

 <details open={change.status==='proposed'&&change.diff.length<20000}>
  <summary>Diff ({change.files.map(f=>f.path).slice(0,4).join(', ')}{change.files.length>4?` and ${change.files.length-4} more`:''})</summary>
  {#if change.truncated}<p class="bad">{t("The diff is too large to show in full. It cannot be released as one change.")}</p>{/if}
  <pre class="diff" aria-label={t("Unified diff")}>{#each lines as l, i (i)}<span class={kind(l)}>{l}</span>{'\n'}{/each}</pre>
 </details>

 {#if change.status==='proposed'}
  {#if error}<p role="alert" class="bad">{error}</p>{/if}
  <form method="POST" {action} class="actions" use:enhance={async({formData,cancel})=>{if(formData.get('action')==='release'){const message=await confirmWithPasskey();if(message){error=message;cancel();return;}}error='';return async({update})=>{await update();};}}>
   <input type="hidden" name="id" value={change.id}/><input type="hidden" name="diffSha" value={change.diffSha}/>
   <label class="sr" for={`cnote-${change.id}`}>{t("Note")}</label><input id={`cnote-${change.id}`} name="note" maxlength="500" placeholder={t("Review note (optional)")}/>
   <button class="btn primary" name="action" value="release" disabled={!change.releasable} title={change.releasable?'Confirm with your passkey to release':'The release gate is not met'}>{t("Release with passkey")}</button>
   <button class="btn quiet" name="action" value="reject">{t("Reject")}</button>
   {#if change.principal===viewer}<button class="btn quiet" name="action" value="withdraw">{t("Withdraw")}</button>{/if}
  </form>
  <p class="meta">{t("Releasing publishes a digest-pinned patch. Q-Kuber never applies code to itself; apply the patch through your deployment pipeline.")}</p>
 {:else}
  <p class="meta">{change.status==='released'?'Released':change.status==='rejected'?'Rejected':'Withdrawn'} by {change.decidedBy?who(change.decidedBy):'—'}{change.decidedAt?` on ${new Date(change.decidedAt).toLocaleString()}`:''}{change.decision?`: ${change.decision}`:''}</p>
  {#if change.status==='released'}<p><a class="btn" href={`/orchestrator/changes/${change.id}/patch`} download>{t("Download patch")}</a> <span class="meta">SHA-256 {change.diffSha.slice(0,16)}…</span></p>{/if}
 {/if}
</section>
<style>
 .change{margin-top:12px;border-top:1px solid var(--line);padding-top:12px;font-size:13px}.eyebrow{font-size:11px;letter-spacing:.14em;color:var(--text-3);margin:0}h3{font-size:15px;margin:2px 0}h4{font-size:13px;margin:12px 0 4px}
 .meta{font-size:12px;color:var(--text-3)}.summary{white-space:pre-wrap}.add{color:var(--sage)}.del{color:var(--clay)}
 .gate{list-style:none;padding:0;margin:0}.gate li{margin:3px 0}.gate .ok span{color:var(--sage)}.gate .bad span,.bad{color:var(--clay)}
 pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;overflow:auto;max-height:420px;background:var(--line-soft);padding:8px;border-radius:6px;margin:6px 0}
 .diff span{display:inline-block;min-width:100%}.diff .add{background:var(--sage-wash);color:inherit}.diff .del{background:var(--clay-wash);color:inherit}.diff .hunk{color:var(--brass-ink)}.diff .file,.diff .head{font-weight:600}
 .actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}.actions input{flex:1;min-width:160px}.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
</style>
