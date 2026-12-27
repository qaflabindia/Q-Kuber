<script lang="ts">
  import { forBook, inr } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const t = useT();
  import { enhance } from "$app/forms";
  import { invalidateAll } from "$app/navigation";
  import Icon from "$lib/components/Icon.svelte";
  import PlanCard from "$lib/components/PlanCard.svelte";
  import { date } from "$lib/format";
  import type { Plan } from "$lib/server/api";

  let { data, form } = $props();
  const f = $derived(form as { form?: string; kind?: string; plan?: Plan; ok?: boolean; message?: string; snapshotId?: string; disputeId?: string } | null);
  let busy = $state(false);
  const submit = () => { busy = true; return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => { busy = false; await update({ reset: false }); }; };
  const g = $derived(data.detail);
  const pct = (bp: number) => `${(bp / 100).toFixed(2).replace(/\.00$/, "")}%`;
  const entityName = (id: string) => g?.entities.find((e) => e.entityId === id)?.name ?? id;
  const METHOD: Record<string, string> = { full: "Full consolidation", equity: "Equity method", excluded: "Excluded" };
  const KIND: Record<string, string> = { consolidate: "Consolidation run", certify: "Certified group close", icMatches: "Intercompany matching" };
</script>

<svelte:head><title>{t("Group consolidation · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{t("Reports")}</div>
  <h1>{t("Group consolidation")}</h1>
  <p class="muted">{t("The group's entities, ownership and intercompany links; intercompany matching for a period; the consolidation run (eliminations and non-controlling interest, posted only to the group's consolidation book); and the certified group close. Runs and closes are prepared here and approved by a person.")}</p>
</header>

{#if !data.groups.length}
  <div class="panel pad"><p class="muted">{t("No group is defined in this workspace yet.")}</p></div>
{:else}
  <form method="GET" class="filters panel pad">
    <div class="field"><label for="g-group">{t("Group")}</label>
      <select id="g-group" name="group">{#each data.groups as x (x.groupId)}<option value={x.groupId} selected={x.groupId === data.groupId}>{x.name}</option>{/each}</select></div>
    <div class="field"><label for="g-end">{t("Period end")}</label><input id="g-end" type="date" name="periodEnd" value={data.periodEnd} /></div>
    <button class="btn quiet">{t("Show")}</button>
  </form>

  {#if data.error}<p class="error" role="alert"><Icon name="alert" size={15} /> {data.error}</p>{/if}
  {#if g}
    <section class="panel pad">
      <h2>Run for {date(data.periodEnd)}</h2>
      <div class="actions">
        {#each [["matches", "Check intercompany matching"], ["consolidate", "Prepare consolidation run"], ["certify", "Prepare certified close"]] as [action, label] (action)}
          <form method="POST" action={`?/${action}`} use:enhance={submit}>
            <input type="hidden" name="groupId" value={g.groupId} /><input type="hidden" name="periodEnd" value={data.periodEnd} />
            <button class={action === "matches" ? "btn quiet" : "btn"} disabled={busy}>{label}</button>
          </form>
        {/each}
      </div>
      {#if f?.form === "plan" && f.message}<p class="error" role="alert"><Icon name="alert" size={15} /> {f.message}</p>{/if}
      {#if f?.form === "plan" && f.plan}
        <h3>{KIND[f.kind ?? ""] ?? "Plan"}</h3>
        <div class="plan"><PlanCard plan={f.plan} onsettled={() => invalidateAll()} /></div>
      {/if}
    </section>

    <div class="grid">
      <section class="panel pad">
        <h2>Entities <span class="faint small">register v{g.registerVersion}</span></h2>
        <ul class="small">{#each g.entities as e (e.entityId)}<li><strong>{e.name}</strong>{e.entityId === g.parentEntityId ? " (parent)" : ""} · {e.bookId ? `book ${e.bookId}` : "linked or outside Q-Kuber"}</li>{/each}</ul>
        <h3>{t("Intercompany links")}</h3>
        <ul class="small">{#each g.icLinks as l, i (i)}<li>{entityName(l.entityId)}: party {l.partyId} is {entityName(l.counterpartyEntityId)}</li>{:else}<li class="faint">{t("None recorded.")}</li>{/each}</ul>
      </section>
      <section class="panel pad">
        <h2>{t("Ownership")}</h2>
        <div class="scroll"><table class="table small">
          <thead><tr><th>{t("Parent")}</th><th>{t("Entity")}</th><th>{t("From")}</th><th class="r">{t("Owned")}</th><th class="r">{t("Voting")}</th><th>{t("Method")}</th></tr></thead>
          <tbody>{#each g.ownership as o (o.recordId)}<tr><td>{entityName(o.parentEntityId)}</td><td>{entityName(o.childEntityId)}</td><td>{date(o.effectiveFrom)}</td>
            <td class="r num">{pct(o.ownershipBp)}</td><td class="r num">{pct(o.votingBp)}</td><td>{METHOD[o.method] ?? o.method}{o.exclusionReason ? ` (${o.exclusionReason})` : ""}</td></tr>
          {:else}<tr><td colspan="6" class="faint">{t("No ownership recorded.")}</td></tr>{/each}</tbody>
        </table></div>
      </section>
    </div>

    <section class="panel pad">
      <h2>{t("Consolidation runs")}</h2>
      <div class="scroll"><table class="table small">
        <thead><tr><th>{t("Period end")}</th><th>{t("Version")}</th><th>{t("Status")}</th><th>{t("Register")}</th><th class="r">{t("Journals")}</th><th>{t("Inputs")}</th></tr></thead>
        <tbody>{#each [...g.runs].reverse() as r (r.runId)}<tr><td>{date(r.periodEnd)}</td><td>v{r.version}</td><td><span class="tag" class:faint={r.status === "superseded"}>{r.status === "active" ? "Active" : "Superseded"}</span></td>
          <td>v{r.registerVersion}</td><td class="r num">{r.journals.length}</td><td class="mono">{r.inputHash.slice(0, 12)}…</td></tr>
        {:else}<tr><td colspan="6" class="faint">{t("No consolidation run yet.")}</td></tr>{/each}</tbody>
      </table></div>
    </section>

    <section class="panel pad">
      <h2>{t("Certified group closes")}</h2>
      {#each [...g.closes].reverse() as c (c.snapshot_id)}
        <div class="close">
          <span>{date(c.period_end)} · v{c.version}{c.previous_snapshot_id ? " (correction)" : ""} · by {c.taken_by} · <span class="mono">{c.content_hash.slice(0, 12)}…</span></span>
          <form method="POST" action="?/reproduce" use:enhance={submit}><input type="hidden" name="groupId" value={g.groupId} /><input type="hidden" name="snapshotId" value={c.snapshot_id} /><button class="btn quiet" disabled={busy}>{t("Reproduce")}</button></form>
          {#if f?.form === "close" && f.snapshotId === c.snapshot_id && f.message}<p class={f.ok ? "ok small" : "error small"} role={f.ok ? "status" : "alert"}>{f.message}</p>{/if}
        </div>
      {:else}<p class="muted small">{t("No certified close yet.")}</p>{/each}
    </section>

    <section class="panel pad">
      <h2>{t("Intercompany disputes")}</h2>
      {#if f?.form === "dispute" && f.message}<p class={f.ok ? "ok small" : "error small"} role={f.ok ? "status" : "alert"}>{f.message}</p>{/if}
      {#each data.disputes as d (d.disputeId)}
        <div class="close">
          <div><strong>{d.itemKey}</strong> · {entityName(d.senderEntityId)} and {entityName(d.receiverEntityId)} · <span class="tag" class:bad={d.status === "open"}>{d.status === "open" ? "Open" : "Resolved"}</span>{d.agreedPaise ? ` · agreed ${inr(d.agreedPaise)}` : ""}</div>
          {#each d.positions as p, i (i)}<p class="small">{entityName(p.entityId)} agrees {inr(p.agreedPaise)} ({p.principal})</p>{/each}
          {#if d.status === "open"}
            <form method="POST" action="?/position" use:enhance={submit} class="inline">
              <input type="hidden" name="groupId" value={g.groupId} /><input type="hidden" name="disputeId" value={d.disputeId} />
              <select name="entityId" aria-label={t("Your side")}><option value={d.senderEntityId}>{entityName(d.senderEntityId)}</option><option value={d.receiverEntityId}>{entityName(d.receiverEntityId)}</option></select>
              <input name="agreed" inputmode="decimal" aria-label={t("Agreed amount in rupees")} placeholder={forBook(t("Agreed ₹"))} required />
              <input name="note" aria-label={t("Basis")} placeholder={t("What it rests on")} required minlength="3" />
              <button class="btn quiet" disabled={busy}>{t("Record position")}</button>
            </form>
            {#if f?.form === "position" && f.disputeId === d.disputeId && f.message}<p class={f.ok ? "ok small" : "error small"}>{f.message}</p>{/if}
          {/if}
        </div>
      {:else}<p class="muted small">{t("No disputes.")}</p>{/each}
      <details class="small"><summary>{t("Open a dispute")}</summary>
        <form method="POST" action="?/dispute" use:enhance={submit} class="inline">
          <input type="hidden" name="groupId" value={g.groupId} /><input type="hidden" name="periodEnd" value={data.periodEnd} />
          <input name="itemKey" aria-label={t("Intercompany item")} placeholder={t("Item key from the matching")} required />
          <input name="reason" aria-label={t("Reason")} placeholder={t("Why the sides disagree")} required minlength="3" />
          <button class="btn quiet" disabled={busy}>{t("Open dispute")}</button>
        </form>
      </details>
    </section>
  {/if}
{/if}

<style>
  .actions, .inline { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
  .close { padding: .5rem 0; border-top: 1px solid var(--line, #eaecf0); display: flex; flex-wrap: wrap; gap: .6rem; align-items: center; }
  .close:first-of-type { border-top: 0; }
  .mono { font-family: ui-monospace, monospace; }
  .plan { margin-top: .6rem; }
  .tag.bad { background: var(--danger-soft, #fee4e2); color: var(--danger, #b42318); }
</style>
