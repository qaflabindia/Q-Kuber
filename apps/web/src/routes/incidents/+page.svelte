<script lang="ts">
  import { forBook, inr } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { enhance } from "$app/forms";
  import Icon from "$lib/components/Icon.svelte";
  import { date } from "$lib/format";

  let { data, form } = $props();
  const f = $derived(form as { form?: string; ok?: boolean; message?: string; incidentId?: string; values?: Record<string, string> } | null);
  const v = $derived(f?.form === "open" && !f.ok ? f.values ?? {} : {});
  let busy = $state(false);
  const submit = () => { busy = true; return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => { busy = false; await update({ reset: false }); }; };
  const STATUS: Record<string, string> = { open: "Open", contained: "Contained", closed: "Closed" };
  const FILTER: Record<string, string> = { unclosed: "Not closed", open: "Open", contained: "Contained", closed: "Closed" };
</script>

<svelte:head><title>{tx("Financial incidents · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{tx("Cash & close")}</div>
  <h1>{tx("Financial incidents")}</h1>
  <p class="muted">{tx("Anything that may have cost money or duplicated postings: a payment sent twice, a wrong rate, a failed import. Record what is affected, contain it, link the correcting journals, and close it with the reconciliation that shows the books are right again. Someone other than the owner closes it.")}</p>
</header>

<form method="GET" class="filters panel pad">
  <div class="field"><label for="i-status">{tx("Show")}</label>
    <select id="i-status" name="status">{#each Object.entries(FILTER) as [k, l] (k)}<option value={k} selected={data.status === k}>{l}</option>{/each}</select></div>
  <button class="btn quiet">{tx("Show")}</button>
</form>

{#if data.error}<p class="error" role="alert"><Icon name="alert" size={15} /> {data.error}</p>{/if}
<!-- A closed incident leaves the default list, so row results are shown here, naming the incident. -->
{#if f?.form === "row" && f.message}<p class={f.ok ? "ok" : "error"} role={f.ok ? "status" : "alert"}><Icon name={f.ok ? "check" : "alert"} size={15} /> {data.incidents.find((x) => x.incidentId === f.incidentId)?.title ?? "Incident"}: {f.message}</p>{/if}

{#if data.canManage}
  <section class="panel pad">
    <h2>{tx("Record an incident")}</h2>
    {#if f?.form === "open" && f.message}<p class={f.ok ? "ok" : "error"} role={f.ok ? "status" : "alert"}><Icon name={f.ok ? "check" : "alert"} size={15} /> {f.message}</p>{/if}
    <form method="POST" action="?/open" use:enhance={submit} class="formgrid">
      <div class="field wide"><label for="n-title">{tx("Title")}</label><input id="n-title" name="title" value={v.title ?? ""} required minlength="3" maxlength="200" /></div>
      <div class="field wide"><label for="n-desc">{tx("What happened")}</label><textarea id="n-desc" name="description" rows="3" required minlength="3" maxlength="4000">{v.description ?? ""}</textarea></div>
      <div class="field"><label for="n-books">{tx("Books affected")}</label><input id="n-books" name="books" value={v.books ?? data.book ?? ""} required placeholder={tx("book ids, comma separated")} /></div>
      <div class="field"><label for="n-periods">{tx("Periods affected")}</label><input id="n-periods" name="periods" value={v.periods ?? ""} required placeholder={tx("2026-11 or FY2026-27")} /></div>
      <div class="field"><label for="n-loss">{forBook(tx("Possible loss (₹)"))}</label><input id="n-loss" name="loss" inputmode="decimal" value={v.loss ?? "0"} /></div>
      <div class="field"><label for="n-owner">{tx("Owner (optional)")}</label><input id="n-owner" name="owner" value={v.owner ?? ""} placeholder={tx("you, unless named")} /></div>
      <label class="check"><input type="checkbox" name="duplication" checked={v.duplication === "on"} /> {tx("Postings may be duplicated")}</label>
      <button class="btn" disabled={busy}>{tx("Record incident")}</button>
    </form>
  </section>
{/if}

{#each data.incidents as i (i.incidentId)}
  <section class="panel pad" aria-label={i.title}>
    <div class="row">
      <h2>{i.title}</h2>
      <span class="tag" class:bad={i.status !== "closed"}>{STATUS[i.status]}</span>
      {#if i.duplication}<span class="tag bad">{tx("Possible duplicate postings")}</span>{/if}
    </div>
    <p>{i.description}</p>
    <dl class="facts small">
      <div><dt>{tx("Possible loss")}</dt><dd class="num">{inr(i.possibleLossPaise)}</dd></div>
      <div><dt>{tx("Books")}</dt><dd>{i.books.join(", ")}</dd></div>
      <div><dt>{tx("Periods")}</dt><dd>{i.periods.join(", ")}</dd></div>
      <div><dt>{tx("Owner")}</dt><dd>{i.owner}</dd></div>
      <div><dt>{tx("Opened")}</dt><dd>{date(i.openedAt.slice(0, 10))} by {i.openedBy}</dd></div>
      {#if i.containment}<div><dt>{tx("Containment")}</dt><dd>{i.containment}</dd></div>{/if}
      {#if i.corrections.length}<div><dt>{tx("Correcting journals")}</dt><dd>{i.corrections.join(", ")}</dd></div>{/if}
      {#if i.closedAt}<div><dt>{tx("Closed")}</dt><dd>{date(i.closedAt.slice(0, 10))} by {i.closedBy} · reconciliation {i.reconciliationRef}</dd></div>{/if}
    </dl>
    {#if i.notes.length}<details class="small"><summary>{i.notes.length} note(s)</summary><ul>{#each i.notes as n, k (k)}<li>{n}</li>{/each}</ul></details>{/if}
    {#if data.canManage && i.status !== "closed"}
      <details class="small"><summary>{tx("Update")}</summary>
        <form method="POST" action="?/update" use:enhance={submit} class="formgrid">
          <input type="hidden" name="incidentId" value={i.incidentId} />
          <div class="field wide"><label for={`c-${i.incidentId}`}>{tx("Containment")}</label><input id={`c-${i.incidentId}`} name="containment" maxlength="4000" placeholder={tx("What was done to stop it")} /></div>
          <div class="field"><label for={`j-${i.incidentId}`}>{tx("Correcting journals")}</label><input id={`j-${i.incidentId}`} name="corrections" placeholder={tx("journal ids")} /></div>
          <div class="field"><label for={`o-${i.incidentId}`}>{tx("New owner")}</label><input id={`o-${i.incidentId}`} name="owner" /></div>
          <div class="field wide"><label for={`t-${i.incidentId}`}>{tx("Note")}</label><input id={`t-${i.incidentId}`} name="note" maxlength="4000" /></div>
          <button class="btn quiet" disabled={busy}>{tx("Save update")}</button>
        </form>
      </details>
      {#if i.owner !== data.principal}
        <form method="POST" action="?/close" use:enhance={submit} class="inline">
          <input type="hidden" name="incidentId" value={i.incidentId} />
          <input name="reconciliationRef" aria-label={tx("Reconciliation reference")} placeholder={tx("Reconciliation reference")} required maxlength="200" />
          <input name="note" aria-label={tx("Closing note")} placeholder={tx("Closing note (optional)")} maxlength="4000" />
          <button class="btn" disabled={busy}>{tx("Close incident")}</button>
        </form>
      {:else}<p class="small faint">{tx("Someone other than you, the owner, closes this incident.")}</p>{/if}
    {/if}
  </section>
{:else}
  <div class="panel pad"><p class="muted">{tx("No incidents to show.")}</p></div>
{/each}

<style>
  .row { display: flex; gap: .6rem; align-items: center; flex-wrap: wrap; }
  .facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); gap: .4rem 1.2rem; margin: .6rem 0; }
  .facts dt { color: var(--muted, #667085); font-size: .8em; }
  .facts dd { margin: 0; overflow-wrap: anywhere; }
  .inline { display: flex; gap: .4rem; flex-wrap: wrap; margin-top: .5rem; }
  .check { display: flex; gap: .4rem; align-items: center; }
  .tag.bad { background: var(--danger-soft, #fee4e2); color: var(--danger, #b42318); }
</style>
