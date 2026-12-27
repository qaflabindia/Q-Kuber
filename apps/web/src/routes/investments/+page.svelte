<script lang="ts">
  import { forBook, inr } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const t = useT();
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
  const all = $derived(v?.instruments ?? []);
  const open = $derived(all.filter((i) => !i.closedOn));
  const held = $derived(all.filter((i) => Number(i.quantity) > 0));
  let pick = $state("");
  const shown = $derived(all.find((i) => i.instrumentId === pick) ?? held[0] ?? all[0]);
  const CLASS: Record<string, string> = { fvtpl: "Fair value through profit or loss", fvoci: "Fair value through OCI", amortised_cost: "Amortised cost", cost: "Cost (long-term)", lower_of_cost_fv: "Lower of cost and fair value" };
  const KIND: Record<string, string> = { equity: "Equity", mutual_fund: "Mutual fund", bond: "Bond", debenture: "Debenture", fixed_deposit: "Fixed deposit", other: "Other" };
  let tab = $state<"buy" | "sell" | "income" | "price" | "revalue" | "reconcile" | "instrument">("buy");
  const TABS = [["buy", "Purchase"], ["sell", "Sale"], ["income", "Dividend or interest"], ["price", "Record a price"], ["revalue", "Fair value"], ["reconcile", "Custodian statement"], ["instrument", "Add an instrument"]] as const;
  let sellOf = $state("");
  const sellLots = $derived(all.find((i) => i.instrumentId === sellOf)?.lots ?? []);
</script>

<svelte:head><title>{t("Investments · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{t("Cash & close")}</div>
  <h1>{t("Investments")}</h1>
  <p class="muted">{t("Each instrument by lot, with its classification, holder and custodian. Sales consume lots once, oldest first unless you name them. Prices keep their source and time and are flagged when stale. Realised gains, dividends, interest and fair value changes are kept on their own accounts, and the custodian's statement is reconciled by quantity and value.")}</p>
</header>

<form method="GET" class="filters panel pad">
  <div class="field"><label for="f-from">{t("From")}</label><input id="f-from" type="date" name="from" value={data.from} /></div>
  <div class="field"><label for="f-to">{t("To")}</label><input id="f-to" type="date" name="to" value={data.to} /></div>
  <button class="btn quiet">{t("Show")}</button>
</form>

{#if f?.message}<p class="error" role="alert"><Icon name="alert" size={15} /> {f.message}</p>{/if}
{#if f?.done}<p class="ok" role="status"><Icon name="check" size={15} /> {f.done}</p>{/if}
{#if f?.plan}<div class="plan"><PlanCard plan={f.plan} /></div>{/if}

{#if !v}
  <div class="panel pad"><p class="error"><Icon name="alert" size={15} /> {t("Investments could not be loaded.")}</p></div>
{:else}
  <section class="panel pad">
    <div class="row"><h2>Holdings at {date(v.to)}</h2>
      {#if v.stale.length}<span class="small error"><Icon name="alert" size={14} /> Stale or missing price: {v.stale.map((s) => `${s.name}${s.priceDate ? ` (${date(s.priceDate)})` : ""}`).join(", ")}</span>{/if}</div>
    <div class="scroll"><table class="table">
      <thead><tr><th>{t("Instrument")}</th><th>{t("Measured at")}</th><th class="r">{t("Units")}</th><th class="r">{t("Cost")}</th><th class="r">{t("Fair value adj.")}</th><th class="r">{t("Carrying")}</th><th>{t("Price")}</th><th class="r">{t("Market value")}</th></tr></thead>
      <tbody>
        {#each all as i (i.instrumentId)}
          <tr class:faded={Number(i.quantity) === 0}><td>{i.name}<div class="faint small">{KIND[i.kind] ?? i.kind}{i.isin ? ` · ${i.isin}` : ""}{i.custodian ? ` · ${i.custodian}` : ""} · {i.term === "current" ? "current" : "non-current"}</div></td>
            <td class="small">{CLASS[i.classification] ?? i.classification}</td><td class="r num">{i.quantity}</td><td class="r num">{inr(i.cost)}</td>
            <td class="r num">{BigInt(i.fairValueAdjustment) ? inr(i.fairValueAdjustment) : ""}</td><td class="r num strong">{inr(i.carrying)}</td>
            <td class="small" class:late={i.price?.stale}>{#if i.price}{i.price.price} on {date(i.price.date)}<div class="faint">{i.price.source}{i.price.stale ? " · stale" : ""}</div>{:else}<span class="faint">{t("none")}</span>{/if}</td>
            <td class="r num">{i.marketValue ? inr(i.marketValue) : ""}</td></tr>
        {:else}<tr><td colspan="8" class="muted">{t("No instruments yet.")}</td></tr>{/each}
      </tbody>
      {#if all.length}<tfoot><tr><th colspan="3">{t("All investments")}</th><th class="r num">{inr(v.totals.cost)}</th><th></th><th class="r num">{inr(v.totals.carrying)}</th><th></th><th class="r num">{inr(v.totals.market)}</th></tr></tfoot>{/if}
    </table></div>
    <p class="faint small">On the balance sheet: {inr(v.totals.nonCurrent)} non-current, {inr(v.totals.current)} current.</p>
  </section>

  <section class="panel pad">
    <h2>{date(v.from)} to {date(v.to)}</h2>
    <div class="kpis">
      <div><span class="faint small">{t("Realised gains")}</span><strong class="num">{inr(v.totals.realised)}</strong></div>
      <div><span class="faint small">{t("Dividends")}</span><strong class="num">{inr(v.totals.dividends)}</strong></div>
      <div><span class="faint small">{t("Interest")}</span><strong class="num">{inr(v.totals.interest)}</strong></div>
      <div><span class="faint small">{t("Fair value changes, profit or loss")}</span><strong class="num">{inr(v.totals.fairValueProfitOrLoss)}</strong></div>
      <div><span class="faint small">{t("Fair value changes, OCI")}</span><strong class="num">{inr(v.totals.fairValueOci)}</strong></div>
    </div>
  </section>

  <section class="panel pad">
    <div class="tabs" role="tablist">{#each TABS as [k, l] (k)}<button type="button" role="tab" aria-selected={tab === k} class:on={tab === k} onclick={() => (tab = k)}>{l}</button>{/each}</div>
    {#snippet pickOne(list: typeof all, any: boolean)}
      <div class="field"><label for="x-ins-{tab}">{t("Instrument")}</label><select id="x-ins-{tab}" name="instrumentId">{#if any}<option value="">{t("Every instrument at fair value")}</option>{/if}{#each list as i (i.instrumentId)}<option value={i.instrumentId}>{i.name}</option>{/each}</select></div>
    {/snippet}
    {#if tab === "buy"}
      <form method="POST" action="?/buy" use:enhance={submit} class="formgrid">
        {@render pickOne(open, false)}
        <div class="field"><label for="b-q">{t("Units")}</label><input id="b-q" name="quantity" required inputmode="decimal" /></div>
        <div class="field"><label for="b-amt">{forBook(t("Total paid (₹)"))}</label><input id="b-amt" name="amount" required inputmode="decimal" /></div>
        <div class="field"><label for="b-date">{t("Date")}</label><input id="b-date" type="date" name="date" value={data.today} /></div>
        <div class="field"><label for="b-bank">{t("From bank account")}</label><input id="b-bank" name="bank" required placeholder={t("account code")} /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{t("Prepare purchase")}</button> <span class="faint small">{t("Becomes a lot. Approved by someone other than the preparer.")}</span></div>
      </form>
    {:else if tab === "sell"}
      <form method="POST" action="?/sell" use:enhance={submit} class="formgrid">
        <div class="field"><label for="s-ins">{t("Instrument")}</label><select id="s-ins" name="instrumentId" bind:value={sellOf}><option value="" disabled>{t("Choose")}</option>{#each held as i (i.instrumentId)}<option value={i.instrumentId}>{i.name} ({i.quantity})</option>{/each}</select></div>
        <div class="field"><label for="s-q">{t("Units")}</label><input id="s-q" name="quantity" required inputmode="decimal" /></div>
        <div class="field"><label for="s-amt">{forBook(t("Net proceeds (₹)"))}</label><input id="s-amt" name="proceeds" required inputmode="decimal" /></div>
        <div class="field"><label for="s-date">{t("Date")}</label><input id="s-date" type="date" name="date" value={data.today} /></div>
        <div class="field"><label for="s-bank">{t("Into bank account")}</label><input id="s-bank" name="bank" required placeholder={t("account code")} /></div>
        {#if sellLots.length > 1}<fieldset class="full lots"><legend class="small">{t("Sell from these lots (leave clear for oldest first)")}</legend>
          {#each sellLots as l (l.lotId)}<label class="small"><input type="checkbox" name="lots" value={l.lotId} /> {date(l.date)}: {l.remaining} units, cost {inr(l.remainingCost)}</label>{/each}</fieldset>{/if}
        <div class="full"><button class="btn primary" disabled={busy}>{t("Prepare sale")}</button> <span class="faint small">{t("Each lot is consumed once; the gain is the proceeds less the lots' carrying amount.")}</span></div>
      </form>
    {:else if tab === "income"}
      <form method="POST" action="?/income" use:enhance={submit} class="formgrid">
        {@render pickOne(all, false)}
        <div class="field"><label for="i-kind">{t("Kind")}</label><select id="i-kind" name="kind"><option value="dividend">{t("Dividend")}</option><option value="interest">{t("Interest")}</option></select></div>
        <div class="field"><label for="i-amt">{forBook(t("Amount (₹)"))}</label><input id="i-amt" name="amount" required inputmode="decimal" /></div>
        <div class="field"><label for="i-date">{t("Date")}</label><input id="i-date" type="date" name="date" value={data.today} /></div>
        <div class="field"><label for="i-bank">{t("Into bank account")}</label><input id="i-bank" name="bank" required placeholder={t("account code")} /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{t("Prepare income")}</button></div>
      </form>
    {:else if tab === "price"}
      <form method="POST" action="?/price" use:enhance={submit} class="formgrid">
        {@render pickOne(all, false)}
        <div class="field"><label for="p-date">{t("Price date")}</label><input id="p-date" type="date" name="date" required value={data.today} /></div>
        <div class="field"><label for="p-price">{forBook(t("Price per unit (₹)"))}</label><input id="p-price" name="price" required inputmode="decimal" /></div>
        <div class="field"><label for="p-src">{t("Source")}</label><input id="p-src" name="source" required minlength="2" placeholder={t("NSE close, AMFI NAV, FIMMDA")} /></div>
        <div class="full"><button class="btn quiet" disabled={busy}>{t("Record price")}</button> <span class="faint small">{t("The time it was recorded is kept with it.")}</span></div>
      </form>
    {:else if tab === "revalue"}
      <form method="POST" action="?/revalue" use:enhance={submit} class="formgrid">
        {@render pickOne(all, true)}
        <div class="field"><label for="r-asof">{t("Valuation date")}</label><input id="r-asof" type="date" name="asOf" value={data.to} /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{t("Prepare revaluation")}</button> <span class="faint small">{t("Instruments at cost or amortised cost are not revalued. A missing price blocks; a stale one is flagged.")}</span></div>
      </form>
    {:else if tab === "reconcile"}
      <form method="POST" action="?/reconcile" use:enhance={submit} class="formgrid">
        <div class="field"><label for="c-cust">{t("Custodian")}</label><input id="c-cust" name="custodian" required minlength="2" placeholder={t("NSDL, CDSL, CAMS")} /></div>
        <div class="field"><label for="c-asof">{t("Statement date")}</label><input id="c-asof" type="date" name="asOf" required value={data.to} /></div>
        <div class="field full"><label for="c-lines">{t("Holdings: ISIN or code, units, value in rupees (optional), one per line")}</label><textarea id="c-lines" name="lines" rows="5" required placeholder={t("INE009A01021, 30, 51000")}></textarea></div>
        <div class="full"><button class="btn quiet" disabled={busy}>{t("Reconcile")}</button></div>
      </form>
    {:else}
      <form method="POST" action="?/instrument" use:enhance={submit} class="formgrid">
        <div class="field"><label for="n-name">{t("Name")}</label><input id="n-name" name="name" required minlength="2" /></div>
        <div class="field"><label for="n-isin">{t("ISIN")}</label><input id="n-isin" name="isin" /></div>
        <div class="field"><label for="n-kind">{t("Kind")}</label><select id="n-kind" name="kind">{#each Object.entries(KIND) as [k, l] (k)}<option value={k}>{l}</option>{/each}</select></div>
        <div class="field"><label for="n-class">{t("Measured at")}</label><select id="n-class" name="classification">{#each Object.entries(CLASS) as [k, l] (k)}<option value={k}>{l}</option>{/each}</select></div>
        <div class="field"><label for="n-term">{t("Term")}</label><select id="n-term" name="term"><option value="non_current">{t("Non-current")}</option><option value="current">{t("Current")}</option></select></div>
        <div class="field"><label for="n-holder">{t("Held in the name of")}</label><input id="n-holder" name="holder" /></div>
        <div class="field"><label for="n-cust">{t("Custodian")}</label><input id="n-cust" name="custodian" placeholder={t("NSDL, CDSL, CAMS")} /></div>
        <div class="field"><label for="n-acct">{t("Demat account or folio")}</label><input id="n-acct" name="account" /></div>
        <div class="field"><label for="n-src">{t("Price source")}</label><input id="n-src" name="priceSource" /></div>
        <div class="field"><label for="n-age">{t("Stale after (days)")}</label><input id="n-age" name="maxAge" inputmode="numeric" value="7" /></div>
        <div class="full"><button class="btn quiet" disabled={busy}>{t("Save instrument")}</button> <span class="faint small">{t("Ind AS 109 / IFRS 9 books use the first three measurements; AS 13 books use cost or the lower of cost and fair value.")}</span></div>
      </form>
    {/if}
  </section>

  {#if shown}
    <div class="grid">
      <section class="panel pad">
        <div class="row"><h2>{t("Lots and activity")}</h2>
          {#if all.length > 1}<select bind:value={pick} aria-label={t("Instrument")}>{#each all as i (i.instrumentId)}<option value={i.instrumentId}>{i.name}</option>{/each}</select>{/if}</div>
        <p class="faint small">{shown.holder ? `Held by ${shown.holder}` : ""}{shown.account ? ` · ${shown.account}` : ""}{shown.ties ? "" : " · lots do not agree with the ledger cost"}</p>
        <div class="scroll"><table class="table">
          <thead><tr><th>{t("Bought")}</th><th class="r">{t("Units")}</th><th class="r">{t("Remaining")}</th><th class="r">{t("Remaining cost")}</th></tr></thead>
          <tbody>{#each shown.lots as l (l.lotId)}<tr><td>{date(l.date)}</td><td class="r num">{l.quantity}</td><td class="r num">{l.remaining}</td><td class="r num">{inr(l.remainingCost)}</td></tr>
          {:else}<tr><td colspan="4" class="muted">{t("No units held.")}</td></tr>{/each}</tbody>
        </table></div>
        <table class="table compact">
          <tbody>
            <tr><td>{t("Purchases")}</td><td class="r num">{inr(shown.period.purchases)}</td></tr>
            <tr><td>{t("Sale proceeds")}</td><td class="r num">{inr(shown.period.proceeds)}</td></tr>
            <tr><td>{t("Realised gain or loss")}</td><td class="r num">{inr(shown.period.realised)}</td></tr>
            <tr><td>{t("Dividends")}</td><td class="r num">{inr(shown.period.dividends)}</td></tr>
            <tr><td>{t("Interest")}</td><td class="r num">{inr(shown.period.interest)}</td></tr>
            <tr><td>{t("Fair value change, profit or loss")}</td><td class="r num">{inr(shown.period.fairValueProfitOrLoss)}</td></tr>
            <tr><td>{t("Fair value change, OCI")}</td><td class="r num">{inr(shown.period.fairValueOci)}</td></tr>
          </tbody>
        </table>
      </section>
      <section class="panel pad">
        <h2>{t("Prices")}</h2>
        {#each shown.prices as p (p.priceId)}<p class="small">{date(p.date)}: <span class="num">{p.price}</span> · {p.source} <span class="faint">· recorded {p.at.slice(0, 16).replace("T", " ")} by {p.by}</span></p>
        {:else}<p class="muted">{t("No prices recorded.")}</p>{/each}
        <h2>{t("Custodian reconciliations")}</h2>
        {#each v.recons as r (r.reconId)}
          <div class="item"><div class="row"><span>{r.custodian} · {date(r.asOf)}</span><span class="small {r.matched ? 'ok' : 'error'}"><Icon name={r.matched ? "check" : "alert"} size={14} /> {r.matched ? "Agrees" : "Differences"}</span></div>
            {#if !r.matched}<ul class="small">{#each r.lines.filter((l) => l.quantityDiff !== "0" || (l.valueDiff ?? "0") !== "0") as l, k (k)}<li>{l.name}: books {l.bookQuantity}, custodian {l.custodianQuantity}{l.valueDiff && l.valueDiff !== "0" ? `; value differs by ${inr(l.valueDiff)}` : ""}</li>{/each}</ul>{/if}</div>
        {:else}<p class="muted">{t("None yet.")}</p>{/each}
      </section>
    </div>
  {/if}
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
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 12px; }
  .kpis div { display: flex; flex-direction: column; gap: 4px; }
  .item { padding: 10px 0; border-bottom: 1px solid var(--line); }
  .item ul { margin: 4px 0 0; padding-left: 18px; }
  .tabs { display: flex; gap: 6px; flex-wrap: wrap; }
  .tabs button { background: none; border: 1px solid var(--line); border-radius: 999px; padding: 4px 12px; cursor: pointer; color: inherit; font: inherit; }
  .tabs button.on { border-color: var(--text); font-weight: 600; }
  .formgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 12px 14px; margin-top: 12px; }
  .formgrid .full { grid-column: 1 / -1; }
  .lots { border: 1px solid var(--line); border-radius: 8px; padding: 8px 12px; display: flex; flex-direction: column; gap: 4px; }
  .compact { margin-top: 12px; }
  tr.faded td { color: var(--muted, inherit); opacity: 0.7; }
  .late { color: var(--clay); }
  .ok { color: var(--sage); display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .error { color: var(--clay); display: flex; gap: 6px; align-items: center; }
  @media (max-width: 980px) { .grid { grid-template-columns: minmax(0, 1fr); } }
</style>
