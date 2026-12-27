<script lang="ts">
  import { inr } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const tx = useT();
  import PublicationLinks from "$lib/components/PublicationLinks.svelte";
  import { enhance } from "$app/forms";
  import Icon from "$lib/components/Icon.svelte";
  import { date } from "$lib/format";
  type PackFigure = { label: string; amount: string | null; nature: string; source: string; href: string | null; note?: string };

  let { data, form } = $props();
  const f = $derived(form as { done?: string; message?: string } | null);
  let busy = $state(false);
  const submit = () => { busy = true; return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => { busy = false; await update({ reset: false }); }; };
  const p = $derived(data.pack);
  const NATURE: Record<string, string> = { actual: "Actual", budget: "Budget", committed: "Committed", forecast: "Forecast", hypothetical: "Hypothetical" };
  const amt = (x: string | null) => (x === null ? "n/a" : inr(x));
</script>

<svelte:head><title>{tx("Management pack · Q-Kuber")}</title></svelte:head>

{#snippet figures(list: PackFigure[])}
  <div class="figs">
    {#each list as x (x.label)}
      <div class="fig">
        <span class="faint small">{x.label}</span>
        <strong class="num">{#if x.href}<a href={x.href}>{amt(x.amount)}</a>{:else}{amt(x.amount)}{/if}</strong>
        <span class="small"><span class="nat {x.nature}">{NATURE[x.nature]}</span> {x.source}{x.note ? ` · ${x.note}` : ""}</span>
      </div>
    {/each}
  </div>
{/snippet}

<header class="top">
  <div class="eyebrow">{tx("Reports")}</div>
  <h1>{tx("Management pack")}</h1>
  <p class="muted">{tx("Results against budget and last year, cash headroom, overdue items, working capital, debt and covenants, capital spending, risks and the actions agreed. Each figure says whether it is actual, budget, committed, forecast or hypothetical, and links to what is behind it.")}</p>
<PublicationLinks params={{report:"management-pack", from:data.from,to:data.to}} />
</header>

<form method="GET" class="filters panel pad">
  <div class="field"><label for="f-from">{tx("From")}</label><input id="f-from" type="date" name="from" value={data.from} /></div>
  <div class="field"><label for="f-to">{tx("To")}</label><input id="f-to" type="date" name="to" value={data.to} /></div>
  <button class="btn quiet">{tx("Show")}</button>
  <button type="button" class="btn quiet" onclick={() => window.print()}>{tx("Print")}</button>
</form>

{#if f?.message}<p class="error" role="alert"><Icon name="alert" size={15} /> {f.message}</p>{/if}
{#if f?.done}<p class="ok" role="status"><Icon name="check" size={15} /> {f.done}</p>{/if}

{#if !p}
  <div class="panel pad"><p class="error"><Icon name="alert" size={15} /> {data.error ?? "The pack could not be prepared."}</p></div>
{:else}
  <section class="panel pad">
    <div class="row"><h2>{tx("1. Results")}</h2><span class="faint small">{date(p.from)} to {date(p.to)} · prior {date(p.prior.from)} to {date(p.prior.to)} · {p.budget ? `budget: ${p.budget.name}` : "no approved budget"}</span></div>
    {@render figures(p.results.figures)}
    <div class="scroll"><table class="table">
      <thead><tr><th>{tx("Account")}</th><th class="r">{tx("Actual")}</th><th class="r">{tx("Budget")}</th><th class="r">{tx("Variance")}</th><th class="r">{tx("Prior period")}</th><th class="r">{tx("Forecast")}</th></tr></thead>
      <tbody>{#each p.results.rows as r (r.accountId)}<tr><td><a href={r.href}>{r.name}</a> <span class="faint small">{r.nature}</span></td><td class="r num">{inr(r.actual)}</td><td class="r num">{r.budget ? inr(r.budget) : ""}</td>
        <td class="r num" class:bad={r.adverse}>{r.variance ? inr(r.variance) : ""}</td><td class="r num">{inr(r.prior)}</td><td class="r num faint">{r.forecast ? inr(r.forecast) : ""}</td></tr>{/each}</tbody>
    </table></div>
  </section>

  <div class="grid">
    <section class="panel pad"><h2>{tx("2. Cash headroom")}</h2>{@render figures(p.cash.figures)}
      {#if p.cash.shortfall}<p class="error small"><Icon name="alert" size={14} /> {p.cash.shortfall.label}: {inr(p.cash.shortfall.amount ?? "0")} below the minimum.</p>{/if}
      {#if p.cash.stale.length}<p class="error small">Stale bank balance: {p.cash.stale.join(", ")}.</p>{/if}</section>
    <section class="panel pad"><h2>{tx("3. Overdue payables and receivables")}</h2>{@render figures(p.overdue.figures)}
      {#each [["Receivables", p.overdue.receivables], ["Payables", p.overdue.payables]] as [t, list] (t)}
        {#if (list as typeof p.overdue.receivables).length}<h3 class="gap">{t}</h3>
          {#each list as typeof p.overdue.receivables as i (i.itemId)}<p class="small">{i.party} {i.docNo ?? ""} · due {date(i.dueDate)} · {i.daysOverdue} days · {inr(i.open)}</p>{/each}{/if}
      {/each}</section>
  </div>

  <div class="grid">
    <section class="panel pad"><h2>{tx("4. Working capital")}</h2>{@render figures(p.workingCapital.figures)}
      <p class="small">Current ratio: {p.workingCapital.currentRatio ?? `n/a${p.workingCapital.currentRatioNote ? ` (${p.workingCapital.currentRatioNote})` : ""}`}</p></section>
    <section class="panel pad"><h2>{tx("5. Debt and covenants")}</h2>
      {#each p.debt.facilities as x (x.lender + x.limit)}<p class="small">{x.lender}: drawn {inr(x.drawn)} of {inr(x.limit)}{x.committed ? " (committed)" : ""}{x.expiresOn ? `, to ${date(x.expiresOn)}` : ""}</p>{:else}<p class="muted small">{tx("No facilities recorded.")}</p>{/each}
      {#each p.debt.covenants as c (c.covenantId)}
        <p class="small"><span class="tag" class:bad={c.status === "breached"}>{c.status}</span> {c.name} ({c.lender}): {c.metricId} {c.value ?? "n/a"} against {c.comparator === "gte" ? "≥" : "≤"} {c.threshold}{c.reason ? ` · ${c.reason}` : ""}</p>
      {/each}
      <form method="POST" action="?/covenant" use:enhance={submit} class="formgrid">
        <div class="field"><label for="c-name">{tx("Covenant")}</label><input id="c-name" name="name" required minlength="2" /></div>
        <div class="field"><label for="c-lender">{tx("Lender")}</label><input id="c-lender" name="lender" required minlength="2" /></div>
        <div class="field"><label for="c-metric">{tx("Metric")}</label><select id="c-metric" name="metricId"><option value="current_ratio">{tx("Current ratio")}</option><option value="debt_to_equity">{tx("Debt to equity")}</option><option value="interest_coverage">{tx("Interest coverage")}</option><option value="quick_ratio">{tx("Quick ratio")}</option><option value="working_capital">{tx("Working capital")}</option></select></div>
        <div class="field"><label for="c-cmp">{tx("Test")}</label><select id="c-cmp" name="comparator"><option value="gte">{tx("at least")}</option><option value="lte">{tx("at most")}</option></select></div>
        <div class="field"><label for="c-thr">{tx("Threshold")}</label><input id="c-thr" name="threshold" required inputmode="decimal" /></div>
        <div class="full"><button class="btn quiet" disabled={busy}>{tx("Add covenant")}</button></div>
      </form></section>
  </div>

  <div class="grid">
    <section class="panel pad"><h2>{tx("6. Capital expenditure")}</h2>{@render figures(p.capex)}</section>
    <section class="panel pad"><h2>{tx("7. Forecast risks")}</h2>
      {#if p.risks.length}{@render figures(p.risks)}{:else}<p class="muted">{tx("None found.")}</p>{/if}
      {#if p.scenarios.length}<h3 class="gap">{tx("Scenarios (not expected)")}</h3>{@render figures(p.scenarios)}{/if}</section>
  </div>

  <section class="panel pad"><h2>{tx("8. Corrective actions")}</h2>
    <div class="scroll"><table class="table">
      <thead><tr><th>{tx("Action")}</th><th>{tx("Owner")}</th><th>{tx("Due")}</th><th>{tx("Status")}</th></tr></thead>
      <tbody>{#each p.actions as a (a.actionId)}<tr class:late={a.overdue}><td>{a.title}{a.ref ? ` · ${a.ref}` : ""}</td><td>{a.owner}</td><td>{date(a.due)}</td>
        <td><form method="POST" action="?/action" use:enhance={submit} class="mini"><input type="hidden" name="actionId" value={a.actionId} /><input type="hidden" name="title" value={a.title} /><input type="hidden" name="owner" value={a.owner} /><input type="hidden" name="due" value={a.due} /><input type="hidden" name="ref" value={a.ref ?? ""} />
          <select name="status" aria-label={tx("Status")} value={a.status}><option value="open">{tx("open")}</option><option value="done">{tx("done")}</option><option value="dropped">{tx("dropped")}</option></select><button class="btn quiet sm" disabled={busy}>{tx("Save")}</button></form></td></tr>
      {:else}<tr><td colspan="4" class="muted">{tx("No actions recorded.")}</td></tr>{/each}</tbody>
    </table></div>
    <form method="POST" action="?/action" use:enhance={submit} class="formgrid">
      <div class="field full"><label for="a-title">{tx("Action")}</label><input id="a-title" name="title" required minlength="3" /></div>
      <div class="field"><label for="a-owner">{tx("Owner")}</label><input id="a-owner" name="owner" required minlength="2" /></div>
      <div class="field"><label for="a-due">{tx("Due")}</label><input id="a-due" type="date" name="due" required /></div>
      <div class="field"><label for="a-ref">{tx("About")}</label><input id="a-ref" name="ref" /></div>
      <div class="full"><button class="btn quiet" disabled={busy}>{tx("Add action")}</button></div>
    </form>
  </section>
  <p class="faint small">Prepared from the ledger at journal {p.ledgerSeq}. {Object.entries(p.natures).map(([k, d]) => `${NATURE[k]}: ${d}`).join(". ")}.</p>
{/if}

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
  .figs { display: grid; grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); gap: 14px; margin: 10px 0 14px; }
  .fig { display: grid; gap: 2px; min-width: 0; }
  .nat { font-size: 11px; padding: 0 6px; border-radius: 999px; border: 1px solid var(--line); }
  .nat.actual { color: var(--sage); border-color: var(--sage); }
  .nat.committed, .nat.budget { color: var(--text-2); }
  .nat.forecast { color: var(--ochre, var(--text-2)); border-style: dashed; }
  .nat.hypothetical { color: var(--clay); border-style: dotted; }
  .mini { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
  .formgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 12px 14px; margin-top: 12px; }
  .formgrid .full { grid-column: 1 / -1; }
  .tag { font-size: 12px; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--line); color: var(--text-2); white-space: nowrap; }
  .tag.bad, .bad { color: var(--clay); border-color: var(--clay); }
  tr.late td { color: var(--clay); }
  h3 { font-size: 15px; font-family: var(--sans); font-weight: 600; margin: 4px 0 0; }
  .gap { margin-top: 16px; }
  .ok { color: var(--sage); display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .error { color: var(--clay); display: flex; gap: 6px; align-items: center; }
  @media (max-width: 980px) { .grid { grid-template-columns: minmax(0, 1fr); } }
  @media print { .filters, form, button { display: none !important; } }
</style>
