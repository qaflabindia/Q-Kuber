<script lang="ts">
  import { inr } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { enhance } from "$app/forms";
  import Icon from "$lib/components/Icon.svelte";
  import { date } from "$lib/format";
  import type { BridgeRunView, RebuildView } from "$lib/server/api";

  let { data, form } = $props();
  const f = $derived(form as { done?: string; message?: string; run?: BridgeRunView; rebuild?: RebuildView } | null);
  let busy = $state(false);
  const submit = () => { busy = true; return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => { busy = false; await update({ reset: false }); }; };
  const a = $derived(data.analysis), acc = $derived(data.accuracy);
  const run = $derived(f?.run ?? a?.runs[0] ?? null);
  const pct = (bp: number | null) => (bp === null ? "—" : `${(bp / 100).toFixed(2)}%`);
  const COMP = ["volume", "mix", "price", "rate", "efficiency", "other"] as const;
  const fyFrom = $derived(data.from), fyTo = $derived(data.fyTo);
</script>

<svelte:head><title>{tx("Forecasts and variance · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{tx("Planning")}</div>
  <h1>{tx("Forecasts and variance")}</h1>
  <p class="muted">{tx("Forecasts built from drivers, with management overlays kept apart and the ledger snapshot frozen, so a rebuild gives the same numbers and later postings never reach them. Accuracy is measured by horizon, with every exclusion shown. Variance bridges split the difference from budget into volume, mix, price, rate, efficiency and other, using approved formulas.")}</p>
</header>

{#if f?.message}<p class="error" role="alert"><Icon name="alert" size={15} /> {f.message}</p>{/if}
{#if f?.done}<p class="ok" role="status"><Icon name="check" size={15} /> {f.done}</p>{/if}

{#if !a}
  <div class="panel pad"><p class="error"><Icon name="alert" size={15} /> {tx("Forecasts and bridges could not be loaded.")}</p></div>
{:else}
  <section class="panel pad">
    <h2>{tx("Forecasts")}</h2>
    <div class="scroll"><table class="table">
      <thead><tr><th>{tx("Forecast")}</th><th>{tx("As of")}</th><th class="r">{tx("Actual to date")}</th><th class="r">{tx("Drivers")}</th><th class="r">{tx("Overlays")}</th><th>{tx("Snapshot")}</th><th></th></tr></thead>
      <tbody>{#each a.forecasts as x (x.versionId)}
        <tr><td>{x.name}<div class="faint small">{x.status} · built by {x.by}</div></td><td>{date(x.asOf)}</td><td class="r num">{inr(x.actual)}</td><td class="r num">{inr(x.driver)}</td><td class="r num">{inr(x.overlay)}</td>
          <td class="small faint">ledger #{x.ledgerSeq} · {x.snapshotHash.slice(0, 10)}</td>
          <td><form method="POST" action="?/rebuild" use:enhance={submit}><input type="hidden" name="versionId" value={x.versionId} /><button class="btn quiet sm" disabled={busy}>{tx("Rebuild")}</button></form></td></tr>
      {:else}<tr><td colspan="7" class="muted">{tx("No forecast built from drivers yet.")}</td></tr>{/each}</tbody>
    </table></div>
    {#if f?.rebuild}
      {@const r = f.rebuild}
      <p class="small {r.reproduced ? 'ok' : 'error'}"><Icon name={r.reproduced ? "check" : "alert"} size={14} /> {r.reproduced ? "Rebuilt from its snapshot: the same lines." : "The rebuild differs from the stored forecast."}
        {r.snapshotMatchesLedger ? " The snapshot is the ledger as it stood at the build." : " The snapshot does not match the ledger at the build."}
        {r.laterPostingsDatedBefore ? ` ${r.changedSince.length} later posting(s) dated on or before ${date(r.asOf)} are not in it.` : ""}</p>
    {/if}
    <details>
      <summary>{tx("Build a forecast")}</summary>
      <form method="POST" action="?/build" use:enhance={submit} class="formgrid">
        <div class="field"><label for="b-name">{tx("Name")}</label><input id="b-name" name="name" required minlength="2" placeholder={tx("Q2 latest estimate")} /></div>
        <div class="field"><label for="b-asof">{tx("As of")}</label><input id="b-asof" type="date" name="asOf" required value={data.today} /></div>
        <div class="field"><label for="b-fyf">{tx("Fiscal year from")}</label><input id="b-fyf" type="date" name="fyFrom" required value={fyFrom} /></div>
        <div class="field"><label for="b-fyt">{tx("to")}</label><input id="b-fyt" type="date" name="fyTo" required value={fyTo} /></div>
        <div class="field"><label for="b-owner">{tx("Owner")}</label><input id="b-owner" name="owner" required minlength="2" placeholder={tx("Head of FP&A")} /></div>
        <div class="field full"><label for="b-drv">{tx("Drivers: account; run_rate, growth, seasonal or fixed; months to average; growth % a month; amount a month (fixed)")}</label>
          <textarea id="b-drv" name="drivers" rows="4" required placeholder={"SALES; growth; 3; 1.5\nRENT; fixed; ; ; 50000"}></textarea></div>
        <div class="field full"><label for="b-ovl">{tx("Overlays: account; month; amount (− to reduce); reason")}</label>
          <textarea id="b-ovl" name="overlays" rows="3" placeholder={tx("SALES; 2026-11; 200000; festive order book")}></textarea></div>
        <div class="field full"><label for="b-ass">{tx("Assumptions")}</label><input id="b-ass" name="assumptions" /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Build forecast")}</button> <span class="faint small">{tx("Created as a draft forecast; submit and approve it on Budgets.")}</span></div>
      </form>
    </details>
  </section>

  <section class="panel pad">
    <form method="GET" class="row"><h2>Accuracy at {date(data.asOf)}</h2><span class="mini"><input type="date" name="asOf" value={data.asOf} aria-label={tx("Evaluate at")} /><button class="btn quiet sm">{tx("Evaluate")}</button></span></form>
    {#if acc && acc.horizons.length}
      <div class="scroll"><table class="table">
        <thead><tr><th>{tx("Months ahead")}</th><th class="r">{tx("Lines")}</th><th class="r">{tx("Absolute error")}</th><th class="r">{tx("Weighted % error")}</th><th class="r">{tx("Bias")}</th><th class="r">{tx("Drivers alone")}</th></tr></thead>
        <tbody>{#each acc.horizons as h (h.horizon)}<tr><td>{h.horizon}</td><td class="r num">{h.lines}{h.inPercentage !== h.lines ? ` (${h.inPercentage} in %)` : ""}</td><td class="r num">{inr(h.absoluteError)}</td>
          <td class="r num">{pct(h.wapeBp)}</td><td class="r num">{pct(h.biasBp)}</td><td class="r num">{pct(h.driverOnlyWapeBp)}</td></tr>{/each}</tbody>
      </table></div>
      <p class="faint small">Actuals are read as at {date(data.asOf)}; nothing dated later is used. "Drivers alone" leaves out the overlays, so the difference is what the overlays added.</p>
    {:else}<p class="muted">{tx("No forecast month has ended by this date.")}</p>{/if}
    {#if acc?.disclosed.length}<details><summary>{acc.disclosed.length} disclosure(s)</summary><ul class="small">{#each acc.disclosed as d, k (k)}<li>{d.accountId ?? "All lines"} {d.month}: {d.reason}</li>{/each}</ul></details>{/if}
    <details>
      <summary>{tx("Exclude a one-off from accuracy")}</summary>
      <form method="POST" action="?/exclude" use:enhance={submit} class="formgrid">
        <div class="field"><label for="x-acc">{tx("Account")}</label><input id="x-acc" name="accountId" required /></div>
        <div class="field"><label for="x-m">{tx("Month (blank: every month)")}</label><input id="x-m" name="month" placeholder="2026-08" /></div>
        <div class="field full"><label for="x-why">{tx("Reason")}</label><input id="x-why" name="reason" required minlength="3" /></div>
        <div class="full"><button class="btn quiet" disabled={busy}>{tx("Save exclusion")}</button></div>
      </form>
    </details>
  </section>

  <section class="panel pad">
    <h2>{tx("Variance bridge")}</h2>
    {#if a.models.length}
      <ul class="models">{#each a.models as m (m.modelId)}<li><strong>{m.name}</strong> <span class="small faint">{m.lines.length} line(s) · {m.status}{m.decidedBy ? ` by ${m.decidedBy}` : ""} · set up by {m.preparedBy}</span>
        {#if m.status === "draft"}<form method="POST" action="?/decide" use:enhance={submit} class="mini"><input type="hidden" name="modelId" value={m.modelId} />
          <select name="approved" aria-label={tx("Decision")}><option value="yes">{tx("Approve")}</option><option value="no">{tx("Reject")}</option></select><input name="note" placeholder={tx("note")} aria-label={tx("Note")} /><button class="btn quiet sm" disabled={busy}>{tx("Record")}</button></form>{/if}</li>{/each}</ul>
    {/if}
    <details>
      <summary>{tx("Set up a model")}</summary>
      <form method="POST" action="?/model" use:enhance={submit} class="formgrid">
        <div class="field"><label for="m-name">{tx("Name")}</label><input id="m-name" name="name" required minlength="2" /></div>
        <div class="field full"><label for="m-lines">{tx("Lines: id; label; revenue or cost; accounts (space-separated); mix family; unit; input unit")}</label>
          <textarea id="m-lines" name="lines" rows="4" required placeholder={"A; Product A; revenue; SALESA; products; units\nLAB; Direct labour; cost; WAGES; ; units; hours"}></textarea></div>
        <div class="full"><button class="btn quiet" disabled={busy}>{tx("Save model")}</button> <span class="faint small">{tx("Approved by someone other than the person who set it up.")}</span></div>
      </form>
    </details>
    {#if a.models.some((m) => m.status === "approved")}
      <form method="POST" action="?/run" use:enhance={submit} class="formgrid">
        <div class="field"><label for="r-model">{tx("Model")}</label><select id="r-model" name="modelId">{#each a.models.filter((m) => m.status === "approved") as m (m.modelId)}<option value={m.modelId}>{m.name}</option>{/each}</select></div>
        <div class="field"><label for="r-ver">{tx("Against")}</label><select id="r-ver" name="versionId">{#each a.versions as v (v.versionId)}<option value={v.versionId}>{v.name} ({v.kind})</option>{/each}</select></div>
        <div class="field"><label for="r-from">{tx("From")}</label><input id="r-from" type="date" name="from" required /></div>
        <div class="field"><label for="r-to">{tx("To")}</label><input id="r-to" type="date" name="to" required value={data.today} /></div>
        <div class="field full"><label for="r-q">{tx("Quantities: line id; budget quantity; actual quantity; budget input; actual input")}</label>
          <textarea id="r-q" name="quantities" rows="4" placeholder={"A; 1000; 1200\nLAB; 1250; 1400; 300; 330"}></textarea></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Run bridge")}</button></div>
      </form>
    {/if}
  </section>

  {#if run}
    <section class="panel pad">
      <div class="row"><h2>{run.model}: {date(run.from)} to {date(run.to)}</h2>
        <span class="small {run.totals.ties ? 'ok' : 'error'}"><Icon name={run.totals.ties ? "check" : "alert"} size={14} /> {run.totals.ties ? "Components add up to the total" : "Components do not add up"}</span></div>
      <p class="small">Profit: budget ({run.version}) {inr(run.totals.budgetProfit)}, actual {inr(run.totals.actualProfit)}, difference {inr(run.totals.total)}.</p>
      <div class="scroll"><table class="table">
        <thead><tr><th>{tx("Line")}</th><th class="r">{tx("Budget")}</th><th class="r">{tx("Actual")}</th>{#each COMP as c (c)}<th class="r">{c[0]!.toUpperCase() + c.slice(1)}</th>{/each}</tr></thead>
        <tbody>
          {#each run.lines as l (l.lineId)}<tr><td>{l.label}{#each l.notes as n (n)}<div class="faint small">{n}</div>{/each}</td><td class="r num">{inr(l.budget)}</td><td class="r num">{inr(l.actual)}</td>
            {#each COMP as c (c)}<td class="r num">{BigInt(l.effect[c]) ? inr(l.effect[c]) : ""}</td>{/each}</tr>{/each}
          {#each run.unmapped as u (u.accountId)}<tr class="late"><td>{u.name} <span class="small">{tx("(unmapped)")}</span></td><td class="r num">{inr(u.budget)}</td><td class="r num">{inr(u.actual)}</td><td colspan="6"></td></tr>{/each}
        </tbody>
        <tfoot><tr><th>{tx("Effect on profit")}</th><th></th><th></th>{#each COMP as c (c)}<th class="r num">{inr(run.totals.components[c])}</th>{/each}</tr>
          {#if run.totals.unmapped !== "0"}<tr><th colspan="3">{tx("Unmapped")}</th><th class="r num">{inr(run.totals.unmapped)}</th><th colspan="5"></th></tr>{/if}</tfoot>
      </table></div>
      <h3>{tx("Narrative")}</h3>
      {#each run.narrative as n (n.component)}
        <div class="item"><p>{n.text}</p>
          {#each n.supported as x, k (k)}<p class="small ok"><Icon name="check" size={13} /> Supported: {x.text} <span class="faint">({x.evidence})</span></p>{/each}
          {#each n.hypotheses as x, k (k)}<p class="small">Hypothesis: {x.text}</p>{/each}
          {#if n.unexplained}<p class="small faint">{tx("No explanation recorded.")}</p>{/if}</div>
      {/each}
      <form method="POST" action="?/explain" use:enhance={submit} class="formgrid">
        <input type="hidden" name="runId" value={run.runId} />
        <div class="field"><label for="e-c">{tx("Component")}</label><select id="e-c" name="component">{#each [...COMP, "unmapped"] as c (c)}<option value={c}>{c}</option>{/each}</select></div>
        <div class="field"><label for="e-l">{tx("Line")}</label><select id="e-l" name="lineId"><option value="">{tx("All lines")}</option>{#each run.lines as l (l.lineId)}<option value={l.lineId}>{l.label}</option>{/each}</select></div>
        <div class="field full"><label for="e-t">{tx("Cause")}</label><input id="e-t" name="text" required minlength="3" /></div>
        <div class="field full"><label for="e-ev">{tx("Evidence (leave blank for a hypothesis)")}</label><input id="e-ev" name="evidence" placeholder={tx("document, circular, report reference")} /></div>
        <div class="full"><button class="btn quiet" disabled={busy}>{tx("Add explanation")}</button></div>
      </form>
    </section>
  {/if}
{/if}

<style>
  .top { margin-bottom: 20px; }
  .top h1 { margin: 8px 0; }
  .top p { margin: 0; max-width: 72ch; }
  .pad { padding: 20px 22px; }
  .panel { margin-bottom: 16px; }
  .scroll { overflow-x: auto; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
  .r { text-align: right; }
  .mini { display: inline-flex; gap: 6px; flex-wrap: wrap; align-items: center; margin: 0; }
  .item { padding: 8px 0; border-bottom: 1px solid var(--line); }
  .item p { margin: 4px 0; }
  .models { margin: 0 0 12px; padding: 0; list-style: none; }
  .models li { padding: 6px 0; display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  details { margin-top: 12px; }
  summary { cursor: pointer; font-weight: 600; }
  .formgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 12px 14px; margin-top: 12px; }
  .formgrid .full { grid-column: 1 / -1; }
  tr.late td { color: var(--clay); }
  .ok { color: var(--sage); display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .error { color: var(--clay); display: flex; gap: 6px; align-items: center; }
</style>
