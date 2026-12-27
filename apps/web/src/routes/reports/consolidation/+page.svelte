<script lang="ts">
  import { inr } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const t = useT();
  import { date } from "$lib/format";
  let { data } = $props();
  const active = (s: { record: { status: string } }) => s.record.status === "active";
</script>

<svelte:head><title>{t("Logical consolidation · Q-Kuber")}</title></svelte:head>
<header class="top">
  <div><div class="eyebrow">{t("Reports · Logical group view")}</div><h1>{t("Combined reporting")}</h1>
    <p class="muted">{t("Entity and child-group snapshots combined for reporting only. Source journals remain in their original books.")}</p></div>
</header>

<form class="filters" method="GET">
  <label>{t("Group")}<select name="group" value={data.groupId}>{#each data.groups as group}<option value={group.groupId}>{group.name} · {group.groupId}</option>{/each}</select></label>
  <label>{t("Period end")}<input type="date" name="periodEnd" value={data.periodEnd} /></label>
  <button class="btn primary">{t("Load view")}</button>
</form>

{#if !data.groupId}
  <section class="panel empty"><h2>{t("No reporting group yet")}</h2><p class="muted">{t("Define a group before creating a logical combined view.")}</p></section>
{:else if !data.steps.length}
  <section class="panel empty"><h2>No logical steps for {date(data.periodEnd)}</h2><p class="muted">{t("A step combines certified entity or child-group snapshots and keeps any parent adjustment outside the source GL.")}</p></section>
{:else}
  {#each data.steps as item (item.record.stepId)}
    <section class:current={active(item)} class="panel step">
      <div class="panel-head"><div><span class="eyebrow">{item.record.status === "active" ? "Current view" : "Superseded view"}</span><h2>Step v{item.record.version} · {date(item.record.periodEnd)}</h2></div><span class="pill">{item.verified ? "Lineage verified" : "Verification failed"}</span></div>
      {#if item.step}
        <div class="meta"><span><b>{item.step.inputs.length}</b> source snapshots</span><span><b>{item.step.adjustments.length}</b> reporting adjustments</span><span>Policy: <code>reporting_only</code></span>{#if item.step.parentGroupId}<span>Parent: <code>{item.step.parentGroupId}</code></span>{/if}</div>
        <div class="grid"><div><h3>{t("Sources")}</h3><ul>{#each item.step.inputs as source}<li><strong>{source.sourceId}</strong> <span class="pill">{source.kind}</span><small>{source.snapshotId} · {source.snapshotHash.slice(0, 12)}…</small></li>{/each}</ul></div><div><h3>{t("Adjustments")}</h3>{#if item.step.adjustments.length}<ul>{#each item.step.adjustments as adjustment}<li><strong>{inr(adjustment.amountPaise)}</strong> · {adjustment.reason}<small>{adjustment.kind} · {adjustment.adjustmentId}</small></li>{/each}</ul>{:else}<p class="muted">{t("None")}</p>{/if}</div></div>
        <p class="hash">Output hash <code>{item.record.contentHash}</code></p>
      {/if}
    </section>
  {/each}
{/if}

<style>
  .top{margin-bottom:22px}.top h1{margin:8px 0}.filters{display:flex;align-items:end;gap:14px;flex-wrap:wrap;margin-bottom:18px}.filters label{display:grid;gap:6px;font-size:12px;color:var(--text-2)}.filters input,.filters select{min-width:220px}.step{margin-bottom:16px}.step.current{border-color:var(--accent)}.panel-head{display:flex;justify-content:space-between;gap:16px;align-items:start}.panel-head h2{margin:6px 0 0}.meta{display:flex;gap:18px;flex-wrap:wrap;margin:18px 0;color:var(--text-2);font-size:13px}.grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:24px;border-top:1px solid var(--line);padding-top:16px}.grid h3{font-size:13px;margin:0 0 8px}.grid ul{list-style:none;padding:0;margin:0}.grid li{padding:8px 0;border-bottom:1px solid var(--line);display:grid;gap:4px}.grid small{color:var(--text-3);font-family:ui-monospace,"SF Mono",Menlo,monospace}.pill{display:inline-block;padding:3px 8px;border-radius:10px;background:var(--ink-3);font-size:11px;color:var(--text-2)}.hash{margin:18px 0 0;color:var(--text-3);font-size:12px}.hash code,code{font-family:ui-monospace,"SF Mono",Menlo,monospace}.empty{padding:28px}.eyebrow{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--text-3)}@media(max-width:700px){.grid{grid-template-columns:minmax(0,1fr)}.filters{display:grid;grid-template-columns:minmax(0,1fr)}.filters label,.filters input,.filters select{width:100%}.panel-head{display:block}}
</style>
