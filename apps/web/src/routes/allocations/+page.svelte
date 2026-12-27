<script lang="ts">
  import { inr } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const t = useT();
  import { enhance } from "$app/forms";
  import Icon from "$lib/components/Icon.svelte";
  import { date } from "$lib/format";

  let { data, form } = $props();
  const f = $derived(form as { done?: string; message?: string } | null);
  let busy = $state(false);
  const submit = () => { busy = true; return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => { busy = false; await update({ reset: false }); }; };
  const p = $derived(data.profitability);
  const rules = $derived((data.all?.rules ?? []).filter((r) => r.dimension === data.dimension));
  const runs = $derived(data.all?.runs ?? []);
  const dims = $derived([...new Set([data.dimension, ...(data.all?.rules ?? []).map((r) => r.dimension)])]);
</script>

<svelte:head><title>{t("Cost allocation · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{t("Planning")}</div>
  <h1>{t("Cost allocation and segment profitability")}</h1>
  <p class="muted">{t("Cost pools are shared out by drivers in a fixed sequence. Contribution is income less the segment's own costs; the fully allocated margin also carries its share of the pools. Both add up to the profit in the ledger, and costs with no segment stay visible as Unassigned.")}</p>
</header>

<form method="GET" class="filters panel pad">
  <div class="field"><label for="f-dim">{t("Dimension")}</label><select id="f-dim" name="dimension">{#each dims as d (d)}<option value={d} selected={d === data.dimension}>{d}</option>{/each}</select></div>
  <div class="field"><label for="f-from">{t("From")}</label><input id="f-from" type="date" name="from" value={data.from} /></div>
  <div class="field"><label for="f-to">{t("To")}</label><input id="f-to" type="date" name="to" value={data.to} /></div>
  <button class="btn quiet">{t("Show")}</button>
</form>

{#if f?.message}<p class="error" role="alert"><Icon name="alert" size={15} /> {f.message}</p>{/if}
{#if f?.done}<p class="ok" role="status"><Icon name="check" size={15} /> {f.done}</p>{/if}

<section class="panel pad">
  <div class="row"><h2>Profitability by {data.dimension}</h2>{#if p}<span class="faint small">{p.basis}</span>{/if}</div>
  {#if !p}<p class="muted">{t("Nothing to show for this period.")}</p>{:else}
    <div class="scroll"><table class="table">
      <thead><tr><th>{t("Segment")}</th><th class="r">{t("Income")}</th><th class="r">{t("Own costs")}</th><th class="r">{t("Contribution")}</th><th class="r">{t("Allocated in")}</th><th class="r">{t("Allocated out")}</th><th class="r">{t("Fully allocated margin")}</th></tr></thead>
      <tbody>{#each p.rows as r (r.segment)}<tr class:muted={r.segment === "UNASSIGNED"}><td>{r.segment === "UNASSIGNED" ? "Unassigned" : r.segment}</td><td class="r num">{inr(r.income)}</td><td class="r num">{inr(r.directCost)}</td>
        <td class="r num">{inr(r.contribution)}</td><td class="r num">{inr(r.allocatedIn)}</td><td class="r num">{inr(r.allocatedOut)}</td><td class="r num strong">{inr(r.fullyAllocated)}</td></tr>{/each}</tbody>
      <tfoot><tr><th>{t("Total")}</th><th></th><th></th><th class="r num">{inr(p.contribution)}</th><th></th><th></th><th class="r num">{inr(p.fullyAllocated)}</th></tr></tfoot>
    </table></div>
    <p class="small {p.ties ? 'ok' : 'error'}"><Icon name={p.ties ? "check" : "alert"} size={14} /> Profit in the ledger {inr(p.profit)}{p.ties ? ": both margins agree to it." : ": the margins do not agree."}</p>
  {/if}
</section>

<div class="grid">
  <section class="panel pad">
    <h2>{t("Runs")}</h2>
    <form method="POST" action="?/run" use:enhance={submit} class="mini"><input type="hidden" name="dimension" value={data.dimension} /><input type="hidden" name="from" value={data.from} /><input type="hidden" name="to" value={data.to} />
      <button class="btn primary" disabled={busy || !rules.length}>Prepare a run for {date(data.from)} to {date(data.to)}</button></form>
    {#each runs as r (r.runId)}
      <div class="item">
        <div class="row"><strong>{r.dimension}, {date(r.from)} to {date(r.to)}</strong>
          <span class="tag" class:bad={r.status === "held"}>{r.decision ? (r.decision.approved ? `approved by ${r.decision.by}` : "rejected") : r.status}</span></div>
        {#each r.held as h}<p class="error small">{h}</p>{/each}
        {#each r.results as x (x.ruleId)}<p class="small">{x.name}: {inr(x.pool)} from {x.source === "UNASSIGNED" ? "unassigned costs" : x.source} → {x.allocations.map((a) => `${a.segment} ${inr(a.amount)}`).join(", ") || "nothing"}</p>{/each}
        <p class="faint small">Prepared by {r.by} on the ledger at journal {r.ledgerSeq}</p>
        {#if !r.decision && r.status === "ready"}
          <form method="POST" action="?/decide" use:enhance={submit} class="mini"><input type="hidden" name="runId" value={r.runId} /><input name="note" placeholder={t("Note")} aria-label={t("Note")} />
            <button class="btn primary sm" name="approved" value="yes" disabled={busy}>{t("Approve")}</button><button class="btn quiet sm" name="approved" value="no" disabled={busy}>{t("Reject")}</button></form>
        {/if}
      </div>
    {:else}<p class="muted">{t("No runs yet.")}</p>{/each}
  </section>

  <section class="panel pad">
    <h2>{t("Rules")}</h2>
    {#each rules as r (r.ruleId)}
      <div class="item"><div class="row"><strong>{r.sequence}. {r.name}</strong>{#if !r.active}<span class="tag">{t("inactive")}</span>{/if}</div>
        <p class="small">Pool: {r.source === "UNASSIGNED" ? "costs with no segment" : r.source}{r.accounts.length ? ` on ${r.accounts.join(", ")}` : ", all expenses"} · by {r.basis}: {r.drivers.map((d) => `${d.segment} ${d.quantity}`).join(", ")}</p></div>
    {:else}<p class="muted">No rules for {data.dimension}.</p>{/each}
    <h3 class="gap">{t("Add or change a rule")}</h3>
    <form method="POST" action="?/rule" use:enhance={submit} class="formgrid">
      <div class="field"><label for="r-name">{t("Name")}</label><input id="r-name" name="name" required minlength="2" /></div>
      <div class="field"><label for="r-seq">{t("Sequence")}</label><input id="r-seq" name="sequence" type="number" min="0" value="1" /></div>
      <div class="field"><label for="r-dim">{t("Dimension")}</label><input id="r-dim" name="dimension" value={data.dimension} required /></div>
      <div class="field"><label for="r-src">{t("Pool (source segment)")}</label><input id="r-src" name="source" placeholder={t("UNASSIGNED")} /></div>
      <div class="field full"><label for="r-acc">{t("Pool accounts (blank: all expenses)")}</label><input id="r-acc" name="accounts" /></div>
      <div class="field full"><label for="r-drv">{t("Drivers (target:quantity)")}</label><input id="r-drv" name="drivers" required placeholder={t("SALES:60, OPS:40")} /></div>
      <div class="field full"><label for="r-basis">{t("Driver basis")}</label><input id="r-basis" name="basis" required minlength="2" placeholder={t("headcount at month end")} /></div>
      <div class="full"><button class="btn quiet" disabled={busy}>{t("Save rule")}</button></div>
    </form>
  </section>
</div>

<style>
  .top { margin-bottom: 20px; }
  .top h1 { margin: 8px 0; }
  .top p { margin: 0; max-width: 72ch; }
  .pad { padding: 20px 22px; }
  .panel { margin-bottom: 16px; }
  .filters { display: flex; gap: 12px; align-items: end; flex-wrap: wrap; }
  .scroll { overflow-x: auto; }
  .grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; align-items: start; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
  .r { text-align: right; }
  .mini { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin: 6px 0; }
  .item { padding: 10px 0; border-bottom: 1px solid var(--line); }
  .item p { margin: 4px 0; }
  .formgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 12px 14px; margin-top: 12px; }
  .formgrid .full { grid-column: 1 / -1; }
  .tag { font-size: 12px; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--line); color: var(--text-2); white-space: nowrap; }
  .tag.bad, .bad { color: var(--clay); border-color: var(--clay); }
  h3 { font-size: 15px; font-family: var(--sans); font-weight: 600; margin: 4px 0 0; }
  .gap { margin-top: 20px; }
  .ok { color: var(--sage); display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .error { color: var(--clay); display: flex; gap: 6px; align-items: center; }
  @media (max-width: 980px) { .grid { grid-template-columns: minmax(0, 1fr); } }
</style>
