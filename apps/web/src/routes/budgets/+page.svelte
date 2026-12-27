<script lang="ts">
  import { forBook, inr } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { enhance } from "$app/forms";
  import Icon from "$lib/components/Icon.svelte";
  import { date } from "$lib/format";

  let { data, form } = $props();
  const f = $derived(form as { done?: string; message?: string } | null);
  let busy = $state(false);
  const submit = () => { busy = true; return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => { busy = false; await update({ reset: false }); }; };
  const v = $derived(data.view);
  const name = (id: string) => data.accounts.find((a) => a.id === id)?.name ?? id;
  const key = (a: string, s: string | null) => `${name(a)}${s ? ` / ${s}` : ""}`;
  const nz = (x: string | null) => (x && BigInt(x) ? inr(x) : "");
  const pending = $derived((v?.requests ?? []).filter((r) => r.status === "requested"));
  const open = $derived((v?.requests ?? []).filter((r) => r.status === "approved"));
  const toRatify = $derived((v?.requests ?? []).filter((r) => r.authority === "emergency" && !r.ratified && r.status !== "rejected"));
  const waiting = $derived((v?.versions ?? []).filter((x) => x.status === "submitted"));
  const transfers = $derived((v?.transfers ?? []).filter((t) => t.status === "pending"));
  const KIND: Record<string, string> = { budget: "Budget", forecast: "Forecast", scenario: "Scenario" };
  let kind = $state("budget");
  let authority = $state("within");
</script>

<svelte:head><title>{tx("Budgets · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{tx("Planning")}</div>
  <h1>{tx("Budgets and spending control")}</h1>
  <p class="muted">{tx("The approved budget against what the ledger shows, open commitments and requests waiting for a decision. Forecasts and scenarios sit beside it and never change it; actuals only ever come from the ledger.")}</p>
</header>

<form method="GET" class="filters panel pad">
  <div class="field"><label for="f-on">{tx("As of")}</label><input id="f-on" type="date" name="on" value={data.on} /></div>
  <button class="btn quiet">{tx("Show")}</button>
</form>

{#if f?.message}<p class="error" role="alert"><Icon name="alert" size={15} /> {f.message}</p>{/if}
{#if f?.done}<p class="ok" role="status"><Icon name="check" size={15} /> {f.done}</p>{/if}

{#if !v}
  <div class="panel pad"><p class="error"><Icon name="alert" size={15} /> {tx("Budgets could not be loaded.")}</p></div>
{:else}
  {#if v.escalations.length}
    <section class="panel pad warn">
      <h2><Icon name="alert" size={16} /> {tx("Emergency spending not ratified in time")}</h2>
      {#each v.escalations as e (e.requestId)}<p>{e.description}: {inr(e.amount)}, by {e.by}, was due for ratification on {date(e.ratifyBy)}.</p>{/each}
    </section>
  {/if}

  <section class="panel pad">
    <div class="row">
      <h2>{v.budget ? v.budget.name : "No approved budget"}</h2>
      {#if v.budget}<span class="faint small">{date(v.budget.fiscalYearFrom)} to {date(v.budget.fiscalYearTo)} · {v.budget.control} limit · {v.budget.basis === "invoiced" ? "consumed when invoiced" : "consumed when recognised"}{v.budget.cash ? " · cash budget" : ""}{v.forecast ? ` · forecast: ${v.forecast.name}` : ""}</span>{/if}
    </div>
    {#if !v.budget}
      <p class="muted">{tx("Nothing can be spent against a budget until one is approved. Prepare one below; someone other than you approves it.")}</p>
    {:else}
      <div class="scroll"><table class="table">
        <thead><tr><th>{tx("Line")}</th><th>{tx("Owner")}</th><th class="r">{tx("Original")}</th><th class="r">{tx("Budget")}</th><th class="r">{tx("Forecast")}</th><th class="r">{tx("Actual")}</th><th class="r">{tx("Committed")}</th><th class="r">{tx("Requested")}</th><th class="r">{tx("Available")}</th></tr></thead>
        <tbody>
          {#each v.rows as r (r.accountId + (r.segment ?? ""))}
            <tr class:late={r.overspent}><td>{key(r.accountId, r.segment)}{#if r.income}<span class="tag">{tx("income")}</span>{/if}</td><td class="small">{r.owner ?? ""}</td>
              <td class="r num faint">{r.baseline !== r.budget ? inr(r.baseline) : ""}</td><td class="r num">{inr(r.budget)}</td><td class="r num faint">{r.forecast ? inr(r.forecast) : ""}</td>
              <td class="r num">{inr(r.actual)}</td><td class="r num">{nz(r.committed)}</td><td class="r num">{nz(r.reserved)}</td>
              <td class="r num strong">{r.income ? "" : inr(r.available)}{#if r.overspent}<span class="tag bad">{tx("over")}</span>{/if}</td></tr>
          {/each}
        </tbody>
      </table></div>
      <p class="faint small">Available = budget − actual − committed − requested. Post a bill or a receipt of goods with the dimension <code>commitment</code> = the request's id and it replaces that much of the commitment. A budget never stops a liability being recorded: it only shows the overspend.</p>
    {/if}
  </section>

  <div class="grid">
    <section class="panel pad">
      <h2>{tx("Requests waiting")}</h2>
      {#each pending as r (r.requestId)}
        <div class="item">
          <div class="row"><strong>{r.description}</strong><span class="num">{inr(r.amount)}</span></div>
          <p class="faint small">{key(r.accountId, r.segment)} · {date(r.date)} · by {r.by} · {inr(r.availableBefore)} was available
            {#if r.authority !== "within"}<span class="tag bad">{r.authority}{r.ratifyBy ? ` · ratify by ${date(r.ratifyBy)}` : ""}</span>{/if}</p>
          {#if r.overrideReason}<p class="small">Reason: {r.overrideReason}</p>{/if}
          <form method="POST" action="?/decideRequest" use:enhance={submit} class="mini"><input type="hidden" name="requestId" value={r.requestId} />
            <input name="note" placeholder={tx("Note")} aria-label={tx("Note")} />
            <button class="btn primary sm" name="approved" value="yes" disabled={busy}>{tx("Approve")}</button><button class="btn quiet sm" name="approved" value="no" disabled={busy}>{tx("Reject")}</button></form>
        </div>
      {:else}<p class="muted">{tx("Nothing waiting.")}</p>{/each}
      {#if toRatify.length}
        <h3 class="gap">{tx("Emergency spending to ratify")}</h3>
        {#each toRatify as r (r.requestId)}
          <div class="item"><div class="row"><span>{r.description} · {inr(r.amount)}</span><span class:bad={r.overdueRatification} class="small">by {date(r.ratifyBy ?? "")}</span></div>
            <form method="POST" action="?/ratify" use:enhance={submit} class="mini"><input type="hidden" name="requestId" value={r.requestId} /><input name="note" placeholder={tx("Note")} aria-label={tx("Note")} /><button class="btn quiet sm" disabled={busy}>{tx("Ratify")}</button></form></div>
        {/each}
      {/if}
      {#if open.length}
        <h3 class="gap">{tx("Open commitments")}</h3>
        {#each open as r (r.requestId)}
          <div class="item"><div class="row"><span>{r.description} · {inr(r.amount)}</span><code class="small">{r.requestId}</code></div>
            <form method="POST" action="?/close" use:enhance={submit} class="mini"><input type="hidden" name="requestId" value={r.requestId} /><input name="reason" required minlength="3" placeholder={tx("Why the rest is not needed")} aria-label={tx("Reason")} /><button class="btn quiet sm" disabled={busy}>{tx("Close")}</button></form></div>
        {/each}
      {/if}
    </section>

    <section class="panel pad">
      <h2>{tx("Request spending")}</h2>
      <form method="POST" action="?/request" use:enhance={submit} class="formgrid">
        <div class="field full"><label for="r-acc">{tx("Account")}</label><select id="r-acc" name="accountId" required>{#each data.accounts.filter((a) => a.nature !== "income") as a (a.id)}<option value={a.id}>{a.name}</option>{/each}</select></div>
        <div class="field"><label for="r-seg">{tx("Segment")}</label><input id="r-seg" name="segment" placeholder={tx("e.g. a cost centre")} /></div>
        <div class="field"><label for="r-amt">{forBook(tx("Amount (₹)"))}</label><input id="r-amt" name="amount" required inputmode="decimal" /></div>
        <div class="field"><label for="r-date">{tx("Date")}</label><input id="r-date" type="date" name="date" value={data.on} required /></div>
        <div class="field"><label for="r-party">{tx("Supplier id")}</label><input id="r-party" name="partyId" /></div>
        <div class="field full"><label for="r-desc">{tx("What for")}</label><input id="r-desc" name="description" required minlength="3" /></div>
        <div class="field"><label for="r-auth">{tx("If over budget")}</label><select id="r-auth" name="authority" bind:value={authority}><option value="within">{tx("Refuse")}</option><option value="override">{tx("Override (my authority)")}</option><option value="emergency">{tx("Emergency, ratify later")}</option></select></div>
        {#if authority !== "within"}<div class="field"><label for="r-why">{tx("Reason")}</label><input id="r-why" name="reason" required minlength="3" /></div>{/if}
        {#if authority === "emergency"}<div class="field"><label for="r-rat">{tx("Ratify by")}</label><input id="r-rat" type="date" name="ratifyBy" required /></div>{/if}
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Request")}</button></div>
      </form>
    </section>
  </div>

  <div class="grid">
    <section class="panel pad">
      <h2>{tx("Versions")}</h2>
      {#each waiting as x (x.versionId)}
        <div class="item"><div class="row"><strong>{KIND[x.kind]}: {x.name}</strong><span class="num">{inr(x.total)}</span></div>
          <p class="faint small">Prepared by {x.preparedBy}{x.revises ? " · a revision" : ""}{x.assumptions ? ` · ${x.assumptions}` : ""}</p>
          <form method="POST" action="?/decide" use:enhance={submit} class="mini"><input type="hidden" name="versionId" value={x.versionId} /><input name="note" placeholder={tx("Note")} aria-label={tx("Note")} />
            <button class="btn primary sm" name="approved" value="yes" disabled={busy}>{tx("Approve")}</button><button class="btn quiet sm" name="approved" value="no" disabled={busy}>{tx("Send back")}</button></form></div>
      {/each}
      <div class="scroll"><table class="table">
        <thead><tr><th>{tx("Version")}</th><th>{tx("Status")}</th><th class="r">{tx("Total")}</th></tr></thead>
        <tbody>{#each v.versions as x (x.versionId)}<tr><td><a href="/budgets/{x.versionId}">{KIND[x.kind]}: {x.name}</a>{#if x.current}<span class="tag">{tx("in force")}</span>{/if}{#if x.superseded}<span class="tag">{tx("superseded")}</span>{/if}</td><td>{x.status}{x.decidedBy ? ` · ${x.decidedBy}` : ""}</td><td class="r num">{inr(x.total)}</td></tr>{/each}</tbody>
      </table></div>
      {#if transfers.length}
        <h3 class="gap">{tx("Transfers waiting")}</h3>
        {#each transfers as t (t.transferId)}
          <div class="item"><p>{inr(t.amount)} from {key(t.fromAccountId, t.fromSegment)} to {key(t.toAccountId, t.toSegment)}: {t.reason} <span class="faint small">· {t.by}</span></p>
            <form method="POST" action="?/decideTransfer" use:enhance={submit} class="mini"><input type="hidden" name="transferId" value={t.transferId} /><input name="note" placeholder={tx("Note")} aria-label={tx("Note")} />
              <button class="btn primary sm" name="approved" value="yes" disabled={busy}>{tx("Approve")}</button><button class="btn quiet sm" name="approved" value="no" disabled={busy}>{tx("Reject")}</button></form></div>
        {/each}
      {/if}
      {#if v.budget}
        <h3 class="gap">{tx("Move budget between lines")}</h3>
        <form method="POST" action="?/transfer" use:enhance={submit} class="formgrid"><input type="hidden" name="versionId" value={v.budget.versionId} />
          <div class="field"><label for="t-from">{tx("From")}</label><select id="t-from" name="fromAccountId">{#each v.rows.filter((r) => !r.income) as r (r.accountId + (r.segment ?? ""))}<option value={r.accountId}>{name(r.accountId)}</option>{/each}</select></div>
          <div class="field"><label for="t-fs">{tx("From segment")}</label><input id="t-fs" name="fromSegment" /></div>
          <div class="field"><label for="t-to">{tx("To")}</label><select id="t-to" name="toAccountId">{#each data.accounts.filter((a) => a.nature !== "income") as a (a.id)}<option value={a.id}>{a.name}</option>{/each}</select></div>
          <div class="field"><label for="t-ts">{tx("To segment")}</label><input id="t-ts" name="toSegment" /></div>
          <div class="field"><label for="t-amt">{forBook(tx("Amount (₹)"))}</label><input id="t-amt" name="amount" required inputmode="decimal" /></div>
          <div class="field"><label for="t-why">{tx("Reason")}</label><input id="t-why" name="reason" required minlength="3" /></div>
          <div class="full"><button class="btn quiet" disabled={busy}>{tx("Request transfer")}</button></div>
        </form>
      {/if}
    </section>

    <section class="panel pad">
      <h2>{tx("Prepare a version")}</h2>
      <form method="POST" action="?/version" use:enhance={submit} class="formgrid">
        <div class="field"><label for="v-kind">{tx("Kind")}</label><select id="v-kind" name="kind" bind:value={kind}><option value="budget">{tx("Budget")}</option><option value="forecast">{tx("Forecast")}</option><option value="scenario">{tx("Scenario")}</option></select></div>
        <div class="field"><label for="v-name">{tx("Name")}</label><input id="v-name" name="name" required minlength="2" /></div>
        <div class="field"><label for="v-from">{tx("Year from")}</label><input id="v-from" type="date" name="fiscalYearFrom" value={data.fiscal.from} required /></div>
        <div class="field"><label for="v-to">{tx("Year to")}</label><input id="v-to" type="date" name="fiscalYearTo" value={data.fiscal.to} required /></div>
        <div class="field"><label for="v-dim">{tx("Segment dimension")}</label><input id="v-dim" name="dimension" placeholder={tx("e.g. costCentre")} /></div>
        <div class="field"><label for="v-rev">{tx("Revises")}</label><select id="v-rev" name="revises"><option value="">{tx("Nothing (new)")}</option>{#each v.versions.filter((x) => x.status === "approved" && x.kind === kind) as x (x.versionId)}<option value={x.versionId}>{x.name}</option>{/each}</select></div>
        {#if kind === "budget"}
          <div class="field"><label for="v-ctl">{tx("Limit")}</label><select id="v-ctl" name="control"><option value="hard">{tx("Hard: refuse above budget")}</option><option value="soft">{tx("Soft: warn")}</option><option value="none">{tx("None")}</option></select></div>
          <div class="field"><label for="v-basis">{tx("Consumed when")}</label><select id="v-basis" name="basis"><option value="accrual">{tx("Recognised (received or accrued)")}</option><option value="invoiced">{tx("Invoiced")}</option></select></div>
          <div class="field"><label for="v-cash">{tx("Cash budget")}</label><select id="v-cash" name="cash"><option value="no">{tx("No")}</option><option value="yes">{tx("Yes")}</option></select></div>
        {:else}
          <div class="field full"><label for="v-ass">{tx("Assumptions")}</label><input id="v-ass" name="assumptions" /></div>
        {/if}
        <div class="field full"><label for="v-lines">{forBook(tx("Lines: account, segment, month, amount (₹), owner, driver"))}</label>
          <textarea id="v-lines" name="lines" rows="6" required placeholder={"BIZEXP,,2026-10,100000,Head of operations,headcount × rate"}></textarea></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Submit for approval")}</button></div>
      </form>
      <p class="faint small">Accounts: {data.accounts.map((a) => `${a.id} (${a.name})`).join(", ")}</p>
    </section>
  </div>
{/if}

<style>
  .top { margin-bottom: 20px; }
  .top h1 { margin: 8px 0; }
  .top p { margin: 0; max-width: 72ch; }
  .pad { padding: 20px 22px; }
  .panel { margin-bottom: 16px; }
  .warn { border-color: var(--clay); color: var(--clay); }
  .filters { display: flex; gap: 12px; align-items: end; flex-wrap: wrap; }
  .scroll { overflow-x: auto; }
  .grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; align-items: start; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
  .r { text-align: right; }
  .mini { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin-top: 6px; }
  .item { padding: 10px 0; border-bottom: 1px solid var(--line); }
  .item p { margin: 4px 0; }
  .formgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 12px 14px; margin-top: 12px; }
  .formgrid .full { grid-column: 1 / -1; }
  textarea { width: 100%; font-family: var(--mono, monospace); }
  .tag { font-size: 12px; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--line); color: var(--text-2); white-space: nowrap; margin-left: 6px; }
  .tag.bad, .bad { color: var(--clay); border-color: var(--clay); }
  tr.late td { color: var(--clay); }
  h3 { font-size: 15px; font-family: var(--sans); font-weight: 600; margin: 4px 0 0; }
  .gap { margin-top: 20px; }
  .ok { color: var(--sage); display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .error { color: var(--clay); display: flex; gap: 6px; align-items: center; }
  @media (max-width: 980px) { .grid { grid-template-columns: minmax(0, 1fr); } }
</style>
