<script lang="ts">
  import { forBook, inr } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { enhance } from "$app/forms";
  import Icon from "$lib/components/Icon.svelte";
  import PlanCard from "$lib/components/PlanCard.svelte";
  import { date } from "$lib/format";
  import type { Plan } from "$lib/server/api";

  let { data, form } = $props();
  const f = $derived(form as { plan?: Plan; done?: string; message?: string } | null);
  let busy = $state(false);
  const submit = () => { busy = true; return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => { busy = false; await update({ reset: false }); }; };
  const v = $derived(data.view);
  const funds = $derived(v?.funds ?? []);
  const open = $derived((v?.register ?? []).filter((x) => !x.closedOn || x.closedOn >= data.today));
  const name = (id: string | null) => (id === null || id === "GENERAL" ? "General fund" : funds.find((x) => x.fundId === id)?.name ?? id);
  const KIND: Record<string, string> = { unrestricted: "Unrestricted", restricted: "Restricted", endowment: "Endowment", unknown: "Not set up" };
  const BREACH: Record<string, string> = { overspent: "Overspent", principal: "Corpus eaten into", outside_period: "Spent outside the fund's period", wrong_bank: "Paid from a bank the fund may not use", unregistered: "Fund not set up" };
  let tab = $state<"transfer" | "grant" | "receipt" | "fund">("transfer");
  const TABS = [["transfer", "Transfer"], ["grant", "Recognise grant"], ["receipt", "Donation receipt"], ["fund", "Set up a fund"]] as const;
</script>

<svelte:head><title>{tx("Funds · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{tx("Books")}</div>
  <h1>{tx("Funds")}</h1>
  <p class="muted">{tx("Each fund's balance from the ledger: what came in, what was spent from it, corpus and transfers. Restricted money is spent only on its purpose and in its period, an endowment's corpus is kept, and every donation receipt is numbered without gaps and tied to the money received.")}</p>
</header>

<form method="GET" class="filters panel pad">
  <div class="field"><label for="f-from">{tx("From")}</label><input id="f-from" type="date" name="from" value={data.from} /></div>
  <div class="field"><label for="f-to">{tx("To")}</label><input id="f-to" type="date" name="to" value={data.to} /></div>
  <button class="btn quiet">{tx("Show")}</button>
</form>

{#if f?.message}<p class="error" role="alert"><Icon name="alert" size={15} /> {f.message}</p>{/if}
{#if f?.done}<p class="ok" role="status"><Icon name="check" size={15} /> {f.done}</p>{/if}
{#if f?.plan}<div class="plan"><PlanCard plan={f.plan} /></div>{/if}

{#if !v}
  <div class="panel pad"><p class="error"><Icon name="alert" size={15} /> {tx("Funds could not be loaded.")}</p></div>
{:else}
  <section class="panel pad">
    <div class="row"><h2>Statement of funds, {date(v.from)} to {date(v.to)}</h2>
      <span class="small {v.ties ? 'ok' : 'error'}"><Icon name={v.ties ? "check" : "alert"} size={14} /> {v.ties ? "Agrees to the ledger" : "Does not agree to the ledger"}</span></div>
    <div class="scroll"><table class="table">
      <thead><tr><th>{tx("Fund")}</th><th>{tx("Kind")}</th><th class="r">{tx("Brought forward")}</th><th class="r">{tx("Income")}</th><th class="r">{tx("Spent")}</th><th class="r">{tx("Corpus")}</th><th class="r">{tx("Transfers")}</th><th class="r">{tx("Closing")}</th><th class="r">{tx("Grants deferred")}</th></tr></thead>
      <tbody>
        {#each funds as r (r.fundId)}
          <tr class:late={!r.ties || BigInt(r.closing) < 0n}><td>{r.name}{#if r.purpose}<div class="faint small">{r.purpose}{r.donor ? ` · ${r.donor}` : ""}</div>{/if}</td>
            <td class="small">{KIND[r.kind] ?? r.kind}</td><td class="r num">{inr((BigInt(r.opening) + BigInt(r.broughtIn)).toString())}</td><td class="r num">{inr(r.income)}</td><td class="r num">{inr(r.expenditure)}</td>
            <td class="r num">{BigInt(r.corpus) ? inr(r.corpus) : ""}</td><td class="r num">{BigInt(r.transfers) ? inr(r.transfers) : ""}</td><td class="r num strong">{inr(r.closing)}</td>
            <td class="r num">{BigInt(r.deferred) ? inr(r.deferred) : ""}</td></tr>
        {/each}
      </tbody>
      <tfoot>
        <tr><th colspan="7">{tx("Unrestricted")}</th><th class="r num">{inr(v.totals.unrestricted)}</th><th></th></tr>
        <tr><th colspan="7">{tx("Restricted")}</th><th class="r num">{inr(v.totals.restricted)}</th><th></th></tr>
        <tr><th colspan="7">{tx("Endowment")}</th><th class="r num">{inr(v.totals.endowment)}</th><th></th></tr>
        <tr><th colspan="7">{tx("All funds")}</th><th class="r num">{inr(v.totals.all)}</th><th class="r num">{inr(v.totals.deferred)}</th></tr>
      </tfoot>
    </table></div>
    {#if v.breaches.length}
      <h3>{tx("Needs attention")}</h3>
      <ul class="breaches">{#each v.breaches as b, k (k)}<li><Icon name="alert" size={14} /> <strong>{name(b.fundId)}</strong>: {BREACH[b.kind] ?? b.kind}. {b.detail}</li>{/each}</ul>
    {/if}
  </section>

  <section class="panel pad">
    <div class="tabs" role="tablist">{#each TABS as [k, l] (k)}<button type="button" role="tab" aria-selected={tab === k} class:on={tab === k} onclick={() => (tab = k)}>{l}</button>{/each}</div>
    {#if tab === "transfer"}
      <form method="POST" action="?/transfer" use:enhance={submit} class="formgrid">
        <div class="field"><label for="t-from">{tx("From")}</label><select id="t-from" name="fromFund"><option value="GENERAL">{tx("General fund")}</option>{#each open as x (x.fundId)}<option value={x.fundId}>{x.name}</option>{/each}</select></div>
        <div class="field"><label for="t-to">{tx("To")}</label><select id="t-to" name="toFund"><option value="GENERAL">{tx("General fund")}</option>{#each open as x (x.fundId)}<option value={x.fundId}>{x.name}</option>{/each}</select></div>
        <div class="field"><label for="t-amt">{forBook(tx("Amount (₹)"))}</label><input id="t-amt" name="amount" required inputmode="decimal" /></div>
        <div class="field"><label for="t-date">{tx("Date")}</label><input id="t-date" type="date" name="date" value={data.today} /></div>
        <div class="field full"><label for="t-why">{tx("Reason")}</label><input id="t-why" name="reason" required minlength="3" placeholder={tx("purpose met, board designation")} /></div>
        <div class="field full"><label for="t-ev">{tx("Release or evidence")}</label><input id="t-ev" name="evidence" placeholder={tx("needed when money leaves a restricted fund or an endowment")} /></div>
        <div class="field"><label for="t-pr">{tx("Endowment principal")}</label><select id="t-pr" name="principal"><option value="no">{tx("Stays")}</option><option value="yes">{tx("Released by its terms")}</option></select></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Prepare transfer")}</button> <span class="faint small">{tx("Approved by someone other than the preparer.")}</span></div>
      </form>
    {:else if tab === "grant"}
      <form method="POST" action="?/grant" use:enhance={submit} class="formgrid">
        <div class="field"><label for="g-fund">{tx("Fund")}</label><select id="g-fund" name="fundId">{#each open as x (x.fundId)}<option value={x.fundId}>{x.name}</option>{/each}</select></div>
        <div class="field"><label for="g-amt">{forBook(tx("Amount (₹)"))}</label><input id="g-amt" name="amount" required inputmode="decimal" /></div>
        <div class="field"><label for="g-date">{tx("Date")}</label><input id="g-date" type="date" name="date" value={data.today} /></div>
        <div class="field full"><label for="g-ev">{tx("Conditions met")}</label><input id="g-ev" name="evidence" required minlength="3" placeholder={tx("milestone report, utilisation certificate")} /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Prepare recognition")}</button> <span class="faint small">{tx("Moves the grant from deferred (a liability) to the fund's income.")}</span></div>
      </form>
    {:else if tab === "receipt"}
      <form method="POST" action="?/receipt" use:enhance={submit} class="formgrid">
        <div class="field"><label for="r-j">{tx("Journal that recorded the money")}</label><input id="r-j" name="journalId" required /></div>
        <div class="field"><label for="r-fund">{tx("Fund")}</label><select id="r-fund" name="fundId"><option value="">{tx("General fund")}</option>{#each open as x (x.fundId)}<option value={x.fundId}>{x.name}</option>{/each}</select></div>
        <div class="field"><label for="r-amt">{forBook(tx("Amount (₹)"))}</label><input id="r-amt" name="amount" required inputmode="decimal" /></div>
        <div class="field"><label for="r-mode">{tx("Paid by")}</label><select id="r-mode" name="mode"><option value="bank">{tx("Bank transfer")}</option><option value="upi">{tx("UPI")}</option><option value="cheque">{tx("Cheque")}</option><option value="cash">{tx("Cash")}</option><option value="kind">{tx("In kind")}</option></select></div>
        <div class="field"><label for="r-date">{tx("Date")}</label><input id="r-date" type="date" name="date" value={data.today} /></div>
        <div class="field"><label for="r-name">{tx("Donor")}</label><input id="r-name" name="donorName" required minlength="2" /></div>
        <div class="field"><label for="r-pan">{tx("PAN")}</label><input id="r-pan" name="pan" /></div>
        <div class="field"><label for="r-party">{tx("Donor id")}</label><input id="r-party" name="donorPartyId" /></div>
        <div class="field full"><label for="r-addr">{tx("Address")}</label><input id="r-addr" name="address" /></div>
        <div class="field"><label for="r-80g">{tx("Section 80G")}</label><select id="r-80g" name="g80"><option value="yes">{tx("Eligible")}</option><option value="no">{tx("Not eligible")}</option></select></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Issue receipt")}</button> <span class="faint small">{tx("Cash over ₹2,000 and gifts in kind get no 80G deduction.")}</span></div>
      </form>
    {:else}
      <form method="POST" action="?/fund" use:enhance={submit} class="formgrid">
        <div class="field"><label for="n-name">{tx("Name")}</label><input id="n-name" name="name" required minlength="2" /></div>
        <div class="field"><label for="n-id">{tx("Code")}</label><input id="n-id" name="fundId" placeholder={tx("from the name")} /></div>
        <div class="field"><label for="n-kind">{tx("Kind")}</label><select id="n-kind" name="kind"><option value="restricted">{tx("Restricted")}</option><option value="unrestricted">{tx("Unrestricted (designated)")}</option><option value="endowment">{tx("Endowment (corpus)")}</option></select></div>
        <div class="field"><label for="n-donor">{tx("Donor")}</label><input id="n-donor" name="donor" /></div>
        <div class="field"><label for="n-start">{tx("Starts")}</label><input id="n-start" type="date" name="startDate" required value={data.from} /></div>
        <div class="field"><label for="n-end">{tx("Spend by")}</label><input id="n-end" type="date" name="endDate" /></div>
        <div class="field"><label for="n-closed">{tx("Closed on")}</label><input id="n-closed" type="date" name="closedOn" /></div>
        <div class="field"><label for="n-banks">{tx("Only these bank accounts")}</label><input id="n-banks" name="banks" placeholder={tx("e.g. FCRA bank account code")} /></div>
        <div class="field full"><label for="n-purpose">{tx("Purpose")}</label><input id="n-purpose" name="purpose" /></div>
        <div class="full"><button class="btn quiet" disabled={busy}>{tx("Save fund")}</button> <span class="faint small">{tx("Tag journal lines with the dimension fund=code. Lines with no fund belong to the general fund.")}</span></div>
      </form>
    {/if}
  </section>

  <div class="grid">
    <section class="panel pad">
      <h2>{tx("Donation receipts")}</h2>
      <div class="scroll"><table class="table">
        <thead><tr><th>{tx("Number")}</th><th>{tx("Date")}</th><th>{tx("Donor")}</th><th>{tx("Fund")}</th><th class="r">{tx("Amount")}</th><th>{tx("80G")}</th><th></th></tr></thead>
        <tbody>{#each [...v.receipts].reverse().slice(0, 50) as r (r.receiptId)}
          <tr class:late={!!r.cancelled}><td class="num">{r.number}</td><td>{date(r.date)}</td><td>{r.donorName}{#if r.pan}<div class="faint small">{r.pan}</div>{/if}</td><td class="small">{name(r.fundId)}</td>
            <td class="r num">{inr(r.amount)}</td><td class="small">{r.section80G ? "Yes" : "No"}{#if r.note}<div class="faint">{r.note}</div>{/if}</td>
            <td>{#if r.cancelled}<span class="small">Cancelled: {r.cancelled.reason}</span>{:else}<form method="POST" action="?/cancel" use:enhance={submit} class="mini"><input type="hidden" name="receiptId" value={r.receiptId} />
              <input name="reason" required minlength="3" placeholder={tx("reason")} aria-label={tx("Reason")} /><button class="btn quiet sm" disabled={busy}>{tx("Cancel")}</button></form>{/if}</td></tr>
        {:else}<tr><td colspan="7" class="muted">{tx("No receipts issued.")}</td></tr>{/each}</tbody>
      </table></div>
    </section>
    <section class="panel pad">
      <h2>{tx("Transfers and grants recognised")}</h2>
      {#each v.movements as m (m.movementId)}
        <div class="item"><div class="row"><span>{m.kind === "grant" ? `Grant recognised · ${name(m.toFund)}` : `${name(m.fromFund)} → ${name(m.toFund)}`} · {date(m.date)}</span><span class="num">{inr(m.amount)}</span></div>
          <p class="faint small">{m.reason}{m.evidence ? ` · ${m.evidence}` : ""}{m.principalReleased ? " · principal released" : ""} · by {m.by}</p></div>
      {:else}<p class="muted">{tx("None in the period.")}</p>{/each}
    </section>
  </div>
{/if}

<style>
  .top { margin-bottom: 20px; }
  .top h1 { margin: 8px 0; }
  .top p { margin: 0; max-width: 72ch; }
  .pad { padding: 20px 22px; }
  .panel { margin-bottom: 16px; }
  .plan { margin-bottom: 16px; }
  .filters { display: flex; gap: 12px; align-items: end; flex-wrap: wrap; }
  .scroll { overflow-x: auto; }
  .grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; align-items: start; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
  .r { text-align: right; }
  .mini { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin: 0; }
  .mini input { max-width: 9rem; }
  .item { padding: 10px 0; border-bottom: 1px solid var(--line); }
  .item p { margin: 4px 0; }
  .breaches { margin: 8px 0 0; padding: 0; list-style: none; color: var(--clay); }
  .breaches li { display: flex; gap: 6px; align-items: baseline; padding: 4px 0; }
  .tabs { display: flex; gap: 6px; flex-wrap: wrap; }
  .tabs button { background: none; border: 1px solid var(--line); border-radius: 999px; padding: 4px 12px; cursor: pointer; color: inherit; font: inherit; }
  .tabs button.on { border-color: var(--text); font-weight: 600; }
  .formgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 12px 14px; margin-top: 12px; }
  .formgrid .full { grid-column: 1 / -1; }
  tr.late td { color: var(--clay); }
  .ok { color: var(--sage); display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .error { color: var(--clay); display: flex; gap: 6px; align-items: center; }
  @media (max-width: 980px) { .grid { grid-template-columns: minmax(0, 1fr); } }
</style>
