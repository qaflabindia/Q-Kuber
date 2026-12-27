<script lang="ts">
  import { forBook, inr } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { enhance } from "$app/forms";
  import Icon from "$lib/components/Icon.svelte";
  import PlanCard from "$lib/components/PlanCard.svelte";
  import { date } from "$lib/format";
  import type { AssetRowView, Plan } from "$lib/server/api";

  let { data, form } = $props();
  const f = $derived(form as { plan?: Plan; done?: string; message?: string } | null);
  let busy = $state(false);
  let open = $state<string | null>(null);
  const submit = () => { busy = true; return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => { busy = false; open = null; await update({ reset: false }); }; };
  const v = $derived(data.view);
  const STATUS: Record<AssetRowView["status"], string> = { cwip: "work in progress", in_use: "in use", partly_disposed: "part disposed", fully_depreciated: "fully depreciated", disposed: "disposed" };
  const CAT: Record<string, string> = { cwip: "Capital work-in-progress", cost: "Gross cost", accDep: "Accumulated depreciation", accImp: "Accumulated impairment" };
  const held = $derived((v?.rows ?? []).filter((r) => r.status !== "disposed"));
  const nz = (x: string) => (BigInt(x) ? inr(x) : "");
</script>

<svelte:head><title>{tx("Fixed assets · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{tx("Fixed assets")}</div>
  <h1>{tx("Fixed asset register")}</h1>
  <p class="muted">Every asset with its capex authorisation, custodian and location. Its amounts come from the ledger: post costs with the dimension <span class="mono">{tx("asset")}</span>. Work in progress is not depreciated until a second person approves it as available for use. Depreciation runs month by month, never twice.</p>
</header>

<form method="GET" class="filters panel pad">
  <div class="field"><label for="f-asof">{tx("As of")}</label><input id="f-asof" type="date" name="asOf" value={data.asOf} /></div>
  <button class="btn quiet">{tx("Show")}</button>
</form>

{#if f?.message}<p class="error" role="alert"><Icon name="alert" size={15} /> {f.message}</p>{/if}
{#if f?.done}<p class="ok" role="status"><Icon name="check" size={15} /> {f.done}</p>{/if}
{#if f?.plan}<div class="plan"><PlanCard plan={f.plan} /></div>{/if}

{#if !v}
  <div class="panel pad"><p class="error"><Icon name="alert" size={15} /> {tx("The register could not be loaded.")}</p></div>
{:else}
  <section class="panel pad">
    <div class="row"><h2>Register at {date(v.asOf)}</h2>
      <form method="POST" action="?/depreciate" use:enhance={submit} class="mini">
        <input type="month" name="period" value={data.period} aria-label={tx("Depreciate to")} /><button class="btn primary sm" disabled={busy}>{tx("Run depreciation")}</button></form></div>
    <div class="scroll"><table class="table">
      <thead><tr><th>{tx("Asset")}</th><th>{tx("Status")}</th><th>{tx("Custodian · location")}</th><th class="r">{tx("CWIP")}</th><th class="r">{tx("Cost")}</th><th class="r">{tx("Acc. depreciation")}</th><th class="r">{tx("Impairment")}</th><th class="r">{tx("Carrying")}</th><th>{tx("Next")}</th><th></th></tr></thead>
      <tbody>
        {#each v.rows as r (r.assetId)}
          <tr>
            <td><strong>{r.name}</strong><div class="faint small">{r.assetClass}{r.parentId ? " · component" : ""}{r.capexRef ? ` · ${r.capexRef}` : ""} · <span class="mono">{r.assetId.slice(0, 8)}</span></div></td>
            <td><span class="tag" class:bad={r.status === "cwip"}>{STATUS[r.status]}</span>{#if r.availableOn}<div class="faint small">since {date(r.availableOn)}</div>{/if}</td>
            <td class="small">{r.custodian ?? "—"} · {r.location ?? "—"}</td>
            <td class="r num">{nz(r.cwip)}</td><td class="r num">{nz(r.cost)}</td><td class="r num">{nz(r.accDep)}</td><td class="r num">{nz(r.accImp)}</td><td class="r num strong">{inr(r.carrying)}</td>
            <td class="small">{r.nextMonth && BigInt(r.nextCharge) ? `${r.nextMonth}: ${inr(r.nextCharge)}` : "—"}<div class="faint">{r.method.toUpperCase()}, {r.lifeMonths} mo{BigInt(r.residual) ? `, residual ${inr(r.residual)}` : ""}</div></td>
            <td>{#if r.status !== "disposed"}<button class="btn quiet sm" type="button" onclick={() => (open = open === r.assetId ? null : r.assetId)}>{open === r.assetId ? "Close" : "Act"}</button>{/if}</td>
          </tr>
          {#if open === r.assetId}
            <tr class="drawer"><td colspan="10"><div class="acts">
              {#if r.status === "cwip"}
                <form method="POST" action="?/capitalise" use:enhance={submit} class="mini"><input type="hidden" name="assetId" value={r.assetId} />
                  <input type="date" name="availableOn" value={data.today} aria-label={tx("Available on")} /><input name="evidence" required minlength="3" placeholder={tx("Evidence: commissioning report…")} aria-label={tx("Evidence")} />
                  <button class="btn primary sm" disabled={busy}>{tx("Capitalise")}</button></form>
              {:else}
                <form method="POST" action="?/dispose" use:enhance={submit} class="mini"><input type="hidden" name="assetId" value={r.assetId} />
                  <input type="date" name="date" value={data.today} aria-label={tx("Date")} /><input name="proceeds" inputmode="decimal" placeholder={forBook(tx("Proceeds ₹ (0 to scrap)"))} aria-label={tx("Proceeds")} />
                  <select name="proceedsAccount" aria-label={tx("Proceeds to")}>{#each data.banks as b (b.id)}<option value={b.id}>{b.name}</option>{/each}</select>
                  <input name="portion" inputmode="decimal" value="100" aria-label={tx("Percent disposed")} class="narrow" />%
                  <input name="reason" required minlength="3" placeholder={tx("Why")} aria-label={tx("Reason")} /><button class="btn quiet sm" disabled={busy}>{tx("Dispose")}</button></form>
                <form method="POST" action="?/impair" use:enhance={submit} class="mini"><input type="hidden" name="assetId" value={r.assetId} />
                  <input name="amount" required inputmode="decimal" placeholder={forBook(tx("Amount ₹"))} aria-label={tx("Impairment amount")} />
                  <select name="reversal" aria-label={tx("Kind")}><option value="no">{tx("Impairment")}</option><option value="yes">{tx("Reversal")}</option></select>
                  <input name="reason" required minlength="3" placeholder={tx("Recoverable amount and how measured")} aria-label={tx("Reason")} /><button class="btn quiet sm" disabled={busy}>{tx("Prepare")}</button></form>
                <form method="POST" action="?/estimate" use:enhance={submit} class="mini"><input type="hidden" name="assetId" value={r.assetId} />
                  <input type="month" name="effectiveFrom" value={r.nextMonth ?? data.period} aria-label={tx("From month")} /><input name="remaining" required inputmode="numeric" placeholder={tx("Months left")} aria-label={tx("Remaining life")} class="narrow" />
                  <input name="residual" inputmode="decimal" placeholder={forBook(tx("Residual ₹"))} aria-label={tx("Residual value")} class="narrow" />
                  <select name="method" aria-label={tx("Method")}><option value="">{tx("same method")}</option><option value="slm">{tx("Straight line")}</option><option value="wdv">{tx("Written down value")}</option></select>
                  <input name="reason" required minlength="3" placeholder={tx("Why")} aria-label={tx("Reason")} /><button class="btn quiet sm" disabled={busy}>{tx("Change estimate")}</button></form>
              {/if}
              {#if data.tax?.blocks.length}
                <form method="POST" action="?/assignBlock" use:enhance={submit} class="mini"><input type="hidden" name="assetId" value={r.assetId} />
                  <select name="blockId" aria-label={tx("Tax block")}>{#each data.tax.blocks as b (b.blockId)}<option value={b.blockId}>{b.name} ({b.rateBp / 100}%)</option>{/each}</select>
                  <input name="taxCost" inputmode="decimal" placeholder={forBook(tx("Tax cost ₹ (book cost)"))} aria-label={tx("Actual cost for tax")} class="narrow" />
                  <select name="eligible" aria-label={tx("Additional depreciation")}><option value="no">{tx("No additional depreciation")}</option><option value="yes">{tx("Eligible new plant (s.32(1)(iia))")}</option></select>
                  <input name="reason" required minlength="3" placeholder={tx("Why this block")} aria-label={tx("Reason")} /><button class="btn quiet sm" disabled={busy}>{tx("Put in tax block")}</button></form>
              {/if}
              <form method="POST" action="?/transfer" use:enhance={submit} class="mini"><input type="hidden" name="assetId" value={r.assetId} />
                <input type="date" name="on" value={data.today} aria-label={tx("On")} /><input name="custodian" value={r.custodian ?? ""} aria-label={tx("Custodian")} placeholder={tx("Custodian")} />
                <input name="location" value={r.location ?? ""} aria-label={tx("Location")} placeholder={tx("Location")} /><input name="reason" required minlength="3" placeholder={tx("Why")} aria-label={tx("Reason")} />
                <button class="btn quiet sm" disabled={busy}>{tx("Transfer")}</button></form>
            </div></td></tr>
          {/if}
        {:else}<tr><td colspan="10" class="faint">{tx("No assets registered yet.")}</td></tr>{/each}
      </tbody>
      {#if v.rows.length}<tfoot><tr><th colspan="3">{tx("Total")}</th><th class="r num">{inr(v.totals.cwip)}</th><th class="r num">{inr(v.totals.cost)}</th><th class="r num">{inr(v.totals.accDep)}</th>
        <th class="r num">{inr(v.totals.accImp)}</th><th class="r num">{inr(v.totals.carrying)}</th><th colspan="2"></th></tr></tfoot>{/if}
    </table></div>
  </section>

  <div class="grid">
    <section class="panel pad">
      <h2>{tx("Agreed to the ledger")}</h2>
      <div class="scroll"><table class="table">
        <thead><tr><th></th><th class="r">{tx("Register")}</th><th class="r">{tx("Not tagged to an asset")}</th><th class="r">{tx("Ledger")}</th><th class="r">{tx("Difference")}</th></tr></thead>
        <tbody>{#each v.tie as t (t.category)}<tr><td>{CAT[t.category] ?? t.category}</td><td class="r num">{inr(t.register)}</td><td class="r num" class:bad={BigInt(t.unallocated) !== 0n}>{nz(t.unallocated)}</td>
          <td class="r num">{inr(t.gl)}</td><td class="r num" class:bad={BigInt(t.difference) !== 0n}>{inr(t.difference)}</td></tr>{/each}</tbody>
      </table></div>
      {#if data.movement}
        {@const m = data.movement}
        <h3>Movement {date(m.from)} to {date(m.to)}</h3>
        <div class="scroll"><table class="table">
          <thead><tr><th></th><th class="r">{tx("Opening")}</th><th class="r">{tx("Additions")}</th><th class="r">{tx("Capitalised")}</th><th class="r">{tx("Charge")}</th><th class="r">{tx("Reversals")}</th><th class="r">{tx("Disposals")}</th><th class="r">{tx("Closing")}</th></tr></thead>
          <tbody>{#each (["cwip", "cost", "accDep", "accImp"] as const) as k (k)}<tr class:bad={!m[k].ties}><td>{CAT[k]}</td><td class="r num">{inr(m[k].opening)}</td><td class="r num">{nz(m[k].additions)}</td>
            <td class="r num">{nz(m[k].capitalised)}</td><td class="r num">{nz(m[k].charge)}</td><td class="r num">{nz(m[k].reversals)}</td><td class="r num">{nz(m[k].disposals)}</td><td class="r num strong">{inr(m[k].closing)}</td></tr>{/each}</tbody>
          <tfoot><tr><th>{tx("Carrying amount")}</th><th class="r num">{inr(m.carrying.opening)}</th><th colspan="5"></th><th class="r num">{inr(m.carrying.closing)}</th></tr></tfoot>
        </table></div>
      {/if}
    </section>

    <section class="panel pad">
      <h2>{tx("Register an asset")}</h2>
      <form method="POST" action="?/register" use:enhance={submit} class="formgrid">
        <div class="field full"><label for="a-name">{tx("Name")}</label><input id="a-name" name="name" required minlength="2" /></div>
        <div class="field"><label for="a-class">{tx("Class")}</label><input id="a-class" name="assetClass" required minlength="2" placeholder={tx("Plant and machinery")} /></div>
        <div class="field"><label for="a-capex">{tx("Capex authorisation")}</label><input id="a-capex" name="capexRef" placeholder={tx("CAPEX/2026/04")} /></div>
        <div class="field"><label for="a-cust">{tx("Custodian")}</label><input id="a-cust" name="custodian" /></div>
        <div class="field"><label for="a-loc">{tx("Location")}</label><input id="a-loc" name="location" /></div>
        <div class="field"><label for="a-parent">{tx("Component of")}</label><select id="a-parent" name="parentId"><option value="">—</option>{#each held as r (r.assetId)}<option value={r.assetId}>{r.name}</option>{/each}</select></div>
        <div class="field"><label for="a-acc">{tx("Cost account")}</label><select id="a-acc" name="costAccount">{#each data.costAccounts as c (c.id)}<option value={c.id}>{c.name}</option>{:else}<option value="PPE">{tx("Property, plant and equipment")}</option>{/each}</select></div>
        <div class="field"><label for="a-method">{tx("Method")}</label><select id="a-method" name="method"><option value="slm">{tx("Straight line")}</option><option value="wdv">{tx("Written down value")}</option></select></div>
        <div class="field"><label for="a-life">{tx("Useful life (months)")}</label><input id="a-life" name="life" required inputmode="numeric" /></div>
        <div class="field"><label for="a-res">{forBook(tx("Residual value (₹)"))}</label><input id="a-res" name="residual" inputmode="decimal" placeholder="0" /></div>
        <div class="field"><label for="a-rate">{tx("WDV rate % a year")}</label><input id="a-rate" name="wdvRate" inputmode="decimal" placeholder={tx("derived from the residual")} /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Register")}</button></div>
      </form>
    </section>
  </div>

  {#if data.tax}
    {@const t = data.tax}
    <section class="panel pad" id="tax">
      <div class="row"><h2>Depreciation as per the Income-tax Act, {t.label}</h2>
        <form method="GET" class="mini"><input type="hidden" name="asOf" value={data.asOf} />
          <input name="taxYear" inputmode="numeric" value={t.year} aria-label={tx("Tax year starting")} class="narrow" /><button class="btn quiet sm">{tx("Show")}</button></form></div>
      <p class="muted small">A separate tax book, never posted: blocks of assets with the rate on the written down value, half the rate for assets put to use for less than 180 days, and short-term capital gains or losses under s.50. {t.closed ? "This year is closed and frozen." : "Figures are live until the year is closed."}</p>
      <div class="scroll"><table class="table">
        <thead><tr><th>{tx("Block")}</th><th class="r">{tx("Rate")}</th><th class="r">{tx("Opening WDV")}</th><th class="r">{tx("Additions ≥180 days")}</th><th class="r">{tx("<180 days")}</th><th class="r">{tx("Deductions")}</th><th class="r">{tx("Depreciation")}</th><th class="r">{tx("Additional")}</th><th class="r">{tx("Closing WDV")}</th><th class="r">{tx("s.50")}</th></tr></thead>
        <tbody>{#each t.blocks as b (b.blockId)}<tr>
          <td><strong>{b.name}</strong>{#each b.problems as p (p)}<div class="bad small">{p}</div>{/each}</td>
          <td class="r">{b.rateBp / 100}%{b.additionalRateBp ? ` + ${b.additionalRateBp / 100}%` : ""}</td>
          <td class="r num">{inr(b.opening)}</td><td class="r num">{nz(b.additionsFull)}</td><td class="r num">{nz(b.additionsHalf)}</td><td class="r num">{nz(b.deductions)}</td>
          <td class="r num">{inr(b.depreciation)}</td><td class="r num">{nz(b.additional)}</td><td class="r num strong">{inr(b.closing)}</td>
          <td class="r num">{BigInt(b.shortTermGain) ? `gain ${inr(b.shortTermGain)}` : BigInt(b.shortTermLoss) ? `loss ${inr(b.shortTermLoss)}` : ""}</td></tr>
        {:else}<tr><td colspan="10" class="faint">{tx("No tax blocks yet. Define them below.")}</td></tr>{/each}</tbody>
        {#if t.blocks.length}<tfoot><tr><th colspan="2">{tx("Total")}</th><th class="r num">{inr(t.totals.opening)}</th><th class="r num">{inr(t.totals.additionsFull)}</th><th class="r num">{inr(t.totals.additionsHalf)}</th>
          <th class="r num">{inr(t.totals.deductions)}</th><th class="r num">{inr(t.totals.depreciation)}</th><th class="r num">{inr(t.totals.additional)}</th><th class="r num">{inr(t.totals.closing)}</th><th></th></tr></tfoot>{/if}
      </table></div>
      {#if t.unassigned.length}<p class="bad small">Not in a block: {t.unassigned.map((u) => u.name).join(", ")}. Put each in a block from its row above.</p>{/if}
      <div class="acts">
        {#if !t.closed}
          <form method="POST" action="?/closeTaxYear" use:enhance={submit} class="mini"><input type="hidden" name="year" value={t.year} /><button class="btn primary sm" disabled={busy}>Close {t.label}</button></form>
        {:else}
          <form method="POST" action="?/deferredTax" use:enhance={submit} class="mini"><input type="hidden" name="year" value={t.year} />
            <input name="rate" required inputmode="decimal" placeholder={tx("Tax rate %, e.g. 25.168")} aria-label={tx("Tax rate")} class="narrow" />
            <input name="rateSource" required minlength="3" placeholder={tx("Basis, e.g. s.115BAA 22% + surcharge + cess")} aria-label={tx("Rate basis")} />
            <input name="recoverability" placeholder={tx("For an asset: evidence of future taxable profit")} aria-label={tx("Recoverability")} />
            <button class="btn primary sm" disabled={busy}>Provide deferred tax at {date(t.to)}</button></form>
        {/if}
        <form method="POST" action="?/defineBlock" use:enhance={submit} class="mini">
          <select name="blockId" aria-label={tx("Block")}><option value="">{tx("New block")}</option>{#each t.blocks as b (b.blockId)}<option value={b.blockId}>Change rate: {b.name}</option>{/each}</select>
          <input name="name" required minlength="2" placeholder={tx("Block, e.g. Plant and machinery (general)")} aria-label={tx("Block name")} />
          <input name="rate" required inputmode="decimal" placeholder={tx("Rate %")} aria-label={tx("Rate")} class="narrow" />
          <input name="additional" inputmode="decimal" placeholder={tx("Additional %")} aria-label={tx("Additional depreciation rate")} class="narrow" />
          <input name="fromYear" required inputmode="numeric" value={t.year} aria-label={tx("From tax year starting")} class="narrow" />
          <input name="openingWdv" inputmode="decimal" placeholder={forBook(tx("WDV brought in ₹"))} aria-label={tx("Written down value brought in")} class="narrow" />
          <input name="source" required minlength="3" placeholder={tx("Source: IT Rules 1962, Appendix I…")} aria-label={tx("Source")} />
          <button class="btn quiet sm" disabled={busy}>{tx("Prepare")}</button></form>
      </div>
    </section>
  {/if}
{/if}

<style>
  .top { margin-bottom: 20px; }
  .top h1 { margin: 8px 0; }
  .top p { margin: 0; max-width: 72ch; }
  .pad { padding: 20px 22px; }
  .panel { margin-bottom: 16px; }
  .filters { display: flex; gap: 12px; align-items: end; flex-wrap: wrap; }
  .scroll { overflow-x: auto; }
  .grid { display: grid; grid-template-columns: minmax(0, 1.5fr) minmax(0, 1fr); gap: 16px; align-items: start; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
  .r { text-align: right; }
  .acts { display: grid; gap: 10px; }
  .mini { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
  .narrow { flex: 1 1 8rem; max-width: 12rem; }
  .narrow[name="openingWdv"] { flex-basis: 10rem; }
  .formgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 12px 14px; margin-top: 12px; }
  .formgrid .full { grid-column: 1 / -1; }
  .tag { font-size: 12px; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--line); color: var(--text-2); white-space: nowrap; }
  .tag.bad, .bad { color: var(--clay); border-color: var(--clay); }
  tr.drawer td { background: var(--paper-2, transparent); }
  h3 { font-size: 15px; font-family: var(--sans); font-weight: 600; margin: 16px 0 8px; }
  .ok { color: var(--sage); display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .error { color: var(--clay); display: flex; gap: 6px; align-items: center; }
  .plan { margin-bottom: 16px; }
  @media (max-width: 980px) { .grid { grid-template-columns: minmax(0, 1fr); } }
</style>
