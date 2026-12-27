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
  const orders = $derived(v?.orders ?? []);
  const approved = $derived(orders.filter((o) => o.status === "approved"));
  const drafts = $derived(orders.filter((o) => o.status === "draft"));
  let pick = $state("");
  const shown = $derived(orders.find((o) => o.poId === pick) ?? orders[0]);
  let recOf = $state(""), invOf = $state(""), retOf = $state("");
  const recOrder = $derived(approved.find((o) => o.poId === recOf));
  const invOrder = $derived(approved.find((o) => o.poId === invOf));
  const retOrder = $derived(approved.find((o) => o.poId === retOf));
  let tab = $state<"receive" | "invoice" | "return" | "order" | "decide" | "cancel">("receive");
  const TABS = [["receive", "Goods receipt"], ["invoice", "Supplier invoice"], ["return", "Return"], ["order", "New order"], ["decide", "Approve an order"], ["cancel", "Cancel unreceived"]] as const;
  const STATUS: Record<string, string> = { draft: "awaiting approval", approved: "approved", rejected: "rejected" };
</script>

<svelte:head><title>{tx("Purchasing · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{tx("Cash & close")}</div>
  <h1>{tx("Purchasing")}</h1>
  <p class="muted">{tx("Purchase orders with every quantity kept per line: ordered, received, accepted, rejected, returned, billed and cancelled. Receipts go to goods received not invoiced at the order price; supplier invoices are matched three ways, and anything outside tolerance is held apart until released. Returns follow the receipts and never touch consumed stock.")}</p>
</header>

{#if f?.message}<p class="error" role="alert"><Icon name="alert" size={15} /> {f.message}</p>{/if}
{#if f?.done}<p class="ok" role="status"><Icon name="check" size={15} /> {f.done}</p>{/if}
{#if f?.plan}<div class="plan"><PlanCard plan={f.plan} /></div>{/if}

{#if !v}
  <div class="panel pad"><p class="error"><Icon name="alert" size={15} /> {tx("Purchasing could not be loaded.")}</p></div>
{:else}
  <section class="panel pad">
    <div class="kpis">
      <div><span class="faint small">{tx("Goods received not invoiced")}</span><strong class="num">{inr(v.grni)}</strong></div>
      <div><span class="faint small">{tx("Orders awaiting approval")}</span><strong class="num">{drafts.length}</strong></div>
      <div><span class="faint small">{tx("Invoices with a held part")}</span><strong class="num">{v.held.length}</strong></div>
      <div><span class="faint small">{tx("Credit notes due from suppliers")}</span><strong class="num">{v.creditNotesDue.length}</strong></div>
    </div>
  </section>

  {#if v.held.length}
    <section class="panel pad">
      <h2>{tx("Held invoices")}</h2>
      {#each v.held as h (h.invoiceId)}
        <div class="item"><div class="row"><span>{h.invoice} on {h.number}</span><span class="small faint">{h.lines.length} line(s){h.freight !== "0" ? ` · freight ${inr(h.freight)}` : ""}</span></div>
          <ul class="small">{#each h.lines as l (l.lineNo)}<li>Line {l.lineNo}: {l.reasons.join("; ")}</li>{/each}</ul>
          <form method="POST" action="?/release" use:enhance={submit} class="inline">
            <input type="hidden" name="invoiceId" value={h.invoiceId} />
            <input name="reason" required minlength="3" placeholder={tx("Why it is now accepted")} aria-label={tx("Reason")} />
            <button class="btn quiet" disabled={busy}>{tx("Prepare release")}</button>
          </form></div>
      {/each}
    </section>
  {/if}

  {#if v.creditNotesDue.length}
    <section class="panel pad">
      <h2>{tx("Credit notes due")}</h2>
      {#each v.creditNotesDue as c (c.returnId)}
        <form method="POST" action="?/credit" use:enhance={submit} class="inline item">
          <span>{c.number}: return of {date(c.date)}, debit note {inr(c.amount)}</span>
          <input type="hidden" name="returnId" value={c.returnId} />
          <input name="number" required placeholder={tx("Credit note no.")} aria-label={tx("Credit note number")} />
          <input type="date" name="date" required value={data.today} aria-label={tx("Credit note date")} />
          <input name="amount" required inputmode="decimal" placeholder={forBook(tx("Amount (₹)"))} aria-label={tx("Amount")} />
          <button class="btn quiet" disabled={busy}>{tx("Record")}</button>
        </form>
      {/each}
    </section>
  {/if}

  <section class="panel pad">
    <div class="tabs" role="tablist">{#each TABS as [k, l] (k)}<button type="button" role="tab" aria-selected={tab === k} class:on={tab === k} onclick={() => (tab = k)}>{l}</button>{/each}</div>
    {#if tab === "receive"}
      <form method="POST" action="?/receive" use:enhance={submit} class="formgrid">
        <div class="field"><label for="r-po">{tx("Order")}</label><select id="r-po" name="poId" bind:value={recOf} required><option value="" disabled>{tx("Choose")}</option>{#each approved as o (o.poId)}<option value={o.poId}>{o.number} · {o.partyId}</option>{/each}</select></div>
        <div class="field"><label for="r-date">{tx("Date")}</label><input id="r-date" type="date" name="date" value={data.today} /></div>
        <div class="field"><label for="r-who">{tx("Received by")}</label><input id="r-who" name="receiver" required minlength="2" /></div>
        <div class="field"><label for="r-ev">{tx("Delivery challan or GRN")}</label><input id="r-ev" name="evidence" required minlength="2" /></div>
        {#if recOrder}
          <div class="full scroll"><table class="table">
            <thead><tr><th>{tx("Line")}</th><th class="r">{tx("Not received")}</th><th>{tx("Received")}</th><th>{tx("Accepted")}</th><th>{tx("Rejected")}</th></tr></thead>
            <tbody>{#each recOrder.lines as l (l.lineNo)}<tr><td>{l.lineNo}. {l.description}</td><td class="r num">{l.notReceived}</td>
              <td><input name="rec-{l.lineNo}" inputmode="decimal" aria-label={tx("Received")} /></td><td><input name="acc-{l.lineNo}" inputmode="decimal" aria-label={tx("Accepted")} placeholder={tx("all")} /></td>
              <td><input name="rej-{l.lineNo}" inputmode="decimal" aria-label={tx("Rejected")} placeholder="0" /></td></tr>{/each}</tbody>
          </table></div>
          <div class="field full"><label for="r-over">{tx("Over-receipt reason (only if more than the order allows)")}</label><input id="r-over" name="overReason" /></div>
        {/if}
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Prepare receipt")}</button> <span class="faint small">{tx("Accepted goods at the order price into GRNI. Approved by someone other than the preparer.")}</span></div>
      </form>
    {:else if tab === "invoice"}
      <form method="POST" action="?/invoice" use:enhance={submit} class="formgrid">
        <div class="field"><label for="i-po">{tx("Order")}</label><select id="i-po" name="poId" bind:value={invOf} required><option value="" disabled>{tx("Choose")}</option>{#each approved as o (o.poId)}<option value={o.poId}>{o.number} · {o.partyId}</option>{/each}</select></div>
        <div class="field"><label for="i-no">{tx("Supplier invoice no.")}</label><input id="i-no" name="number" required /></div>
        <div class="field"><label for="i-date">{tx("Invoice date")}</label><input id="i-date" type="date" name="date" value={data.today} /></div>
        <div class="field"><label for="i-due">{tx("Due (default: credit days)")}</label><input id="i-due" type="date" name="due" /></div>
        <div class="field"><label for="i-fr">{forBook(tx("Freight (₹)"))}</label><input id="i-fr" name="freight" inputmode="decimal" placeholder="0" /></div>
        {#if invOrder}
          <div class="full scroll"><table class="table">
            <thead><tr><th>{tx("Line")}</th><th class="r">{tx("Not yet billed")}</th><th>{tx("Quantity")}</th><th>{forBook(tx("Unit price (₹)"))}</th><th>{forBook(tx("GST (₹)"))}</th><th>{tx("Approve outside tolerance: reason")}</th></tr></thead>
            <tbody>{#each invOrder.lines as l (l.lineNo)}<tr><td>{l.lineNo}. {l.description}<div class="faint small">order price {l.price}, GST {l.taxRateBp / 100}%</div></td><td class="r num">{l.unbilled}</td>
              <td><input name="iq-{l.lineNo}" inputmode="decimal" aria-label={tx("Quantity billed")} /></td><td><input name="ip-{l.lineNo}" inputmode="decimal" aria-label={tx("Unit price")} value={l.price} /></td>
              <td><input name="it-{l.lineNo}" inputmode="decimal" aria-label={tx("GST")} /></td><td><input name="ia-{l.lineNo}" aria-label={tx("Approval reason")} /></td></tr>{/each}</tbody>
          </table></div>
          <div class="field full"><label for="i-af">{tx("Approve freight above the order: reason")}</label><input id="i-af" name="approveFreight" /></div>
        {/if}
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Prepare match")}</button> <span class="faint small">{tx("Lines outside tolerance are held, unposted, unless you give a reason for the checker to approve.")}</span></div>
      </form>
    {:else if tab === "return"}
      <form method="POST" action="?/return" use:enhance={submit} class="formgrid">
        <div class="field"><label for="t-po">{tx("Order")}</label><select id="t-po" name="poId" bind:value={retOf} required><option value="" disabled>{tx("Choose")}</option>{#each approved as o (o.poId)}<option value={o.poId}>{o.number} · {o.partyId}</option>{/each}</select></div>
        <div class="field"><label for="t-line">{tx("Line")}</label><select id="t-line" name="lineNo" required>{#each retOrder?.lines ?? [] as l (l.lineNo)}<option value={l.lineNo}>{l.lineNo}. {l.description} (accepted {l.accepted}, returned {l.returned})</option>{/each}</select></div>
        <div class="field"><label for="t-q">{tx("Quantity")}</label><input id="t-q" name="qty" required inputmode="decimal" /></div>
        <div class="field"><label for="t-date">{tx("Date")}</label><input id="t-date" type="date" name="date" value={data.today} /></div>
        <div class="field full"><label for="t-why">{tx("Reason")}</label><input id="t-why" name="reason" required minlength="3" /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Prepare return")}</button> <span class="faint small">{tx("Unbilled goods clear GRNI first; billed goods become a debit note against the invoice.")}</span></div>
      </form>
    {:else if tab === "order"}
      <form method="POST" action="?/order" use:enhance={submit} class="formgrid">
        <div class="field"><label for="o-no">{tx("Order no.")}</label><input id="o-no" name="number" required /></div>
        <div class="field"><label for="o-sup">{tx("Supplier code")}</label><input id="o-sup" name="partyId" required /></div>
        <div class="field"><label for="o-date">{tx("Date")}</label><input id="o-date" type="date" name="date" required value={data.today} /></div>
        <div class="field"><label for="o-cur">{tx("Currency")}</label><input id="o-cur" name="currency" value="INR" maxlength="3" /></div>
        <div class="field"><label for="o-cd">{tx("Credit days")}</label><input id="o-cd" name="creditDays" inputmode="numeric" value="30" /></div>
        <div class="field full"><label for="o-lines">{tx("Lines: code, description, quantity, unit price, GST %, location (stock items only), approved requisition (optional)")}</label>
          <textarea id="o-lines" name="lines" rows="4" required placeholder={tx("ITEM-WIDGET, Widget 10mm, 100, 100, 18, W1 BIZEXP, Annual maintenance, 1, 25000, 18")}></textarea></div>
        <div class="field"><label for="o-fr">{forBook(tx("Agreed freight (₹)"))}</label><input id="o-fr" name="freight" inputmode="decimal" placeholder="0" /></div>
        <div class="field"><label for="o-basis">{tx("Price tolerance on")}</label><select id="o-basis" name="basis"><option value="unit">{tx("Unit price")}</option><option value="line">{tx("Line value")}</option></select></div>
        <div class="field"><label for="o-pp">{tx("Price tolerance %")}</label><input id="o-pp" name="pricePct" inputmode="decimal" placeholder="0" /></div>
        <div class="field"><label for="o-pa">{forBook(tx("or up to (₹)"))}</label><input id="o-pa" name="priceAbs" inputmode="decimal" placeholder="0" /></div>
        <div class="field"><label for="o-ov">{tx("Over-receipt %")}</label><input id="o-ov" name="overPct" inputmode="decimal" placeholder="0" /></div>
        <div class="field full"><label for="o-note">{tx("Note")}</label><input id="o-note" name="note" /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Save order")}</button> <span class="faint small">{tx("Approved by someone other than you before goods are received.")}</span></div>
      </form>
    {:else if tab === "decide"}
      <form method="POST" action="?/decide" use:enhance={submit} class="formgrid">
        <div class="field"><label for="d-po">{tx("Order")}</label><select id="d-po" name="poId" required>{#each drafts as o (o.poId)}<option value={o.poId}>{o.number} · {o.partyId} · by {o.preparedBy}</option>{/each}</select></div>
        <div class="field"><label for="d-ok">{tx("Decision")}</label><select id="d-ok" name="approved"><option value="yes">{tx("Approve")}</option><option value="no">{tx("Reject")}</option></select></div>
        <div class="field full"><label for="d-note">{tx("Note")}</label><input id="d-note" name="note" /></div>
        <div class="full"><button class="btn primary" disabled={busy || !drafts.length}>{tx("Record decision")}</button></div>
      </form>
    {:else}
      <form method="POST" action="?/cancel" use:enhance={submit} class="formgrid">
        <div class="field"><label for="c-po">{tx("Order")}</label><select id="c-po" name="poId" required>{#each approved as o (o.poId)}<option value={o.poId}>{o.number}</option>{/each}</select></div>
        <div class="field"><label for="c-line">{tx("Line no.")}</label><input id="c-line" name="lineNo" required inputmode="numeric" /></div>
        <div class="field"><label for="c-q">{tx("Quantity")}</label><input id="c-q" name="qty" required inputmode="decimal" /></div>
        <div class="field full"><label for="c-why">{tx("Reason")}</label><input id="c-why" name="reason" required minlength="3" /></div>
        <div class="full"><button class="btn quiet" disabled={busy}>{tx("Cancel quantity")}</button> <span class="faint small">{tx("Only what is not yet received; received goods are returned instead.")}</span></div>
      </form>
    {/if}
  </section>

  <section class="panel pad">
    <div class="row"><h2>{tx("Orders")}</h2>
      {#if orders.length > 1}<select bind:value={pick} aria-label={tx("Order")}>{#each orders as o (o.poId)}<option value={o.poId}>{o.number}</option>{/each}</select>{/if}</div>
    {#if !shown}<p class="muted">{tx("No purchase orders yet.")}</p>
    {:else}
      <p class="small faint">{shown.number} · {shown.partyId} · {date(shown.date)} · {STATUS[shown.status]} · tolerance {shown.tolerance.priceBp / 100}% or {inr(shown.tolerance.priceAbs)} per {shown.tolerance.basis === "unit" ? "unit" : "line"}, over-receipt {shown.tolerance.overReceiptBp / 100}%
        {#if !shown.grniExplained}<span class="error"> {tx("· GRNI does not agree with the quantities")}</span>{/if}</p>
      <div class="scroll"><table class="table">
        <thead><tr><th>{tx("Line")}</th><th class="r">{tx("Ordered")}</th><th class="r">{tx("Cancelled")}</th><th class="r">{tx("Received")}</th><th class="r">{tx("Accepted")}</th><th class="r">{tx("Rejected")}</th><th class="r">{tx("Returned")}</th><th class="r">{tx("Billed")}</th><th class="r">{tx("Held")}</th><th class="r">{tx("Not received")}</th><th class="r">{tx("GRNI")}</th></tr></thead>
        <tbody>{#each shown.lines as l (l.lineNo)}<tr><td>{l.lineNo}. {l.description}<div class="faint small">{l.price} a {l.unit}{l.location ? ` · ${l.location}` : ""}</div></td>
          <td class="r num">{l.ordered}</td><td class="r num">{l.cancelled}</td><td class="r num">{l.received}</td><td class="r num">{l.accepted}</td><td class="r num">{l.rejected}</td>
          <td class="r num">{l.returned}</td><td class="r num">{l.billed}</td><td class="r num">{l.held}</td><td class="r num">{l.notReceived}</td><td class="r num" class:late={!l.grniExplained}>{inr(l.grni)}</td></tr>{/each}</tbody>
      </table></div>
      <div class="grid">
        <div><h3>{tx("Invoices")}</h3>
          {#each shown.invoices as i (i.invoiceId)}<p class="small">{i.number} · {date(i.date)}, due {date(i.due)}: {i.lines.map((l) => `line ${l.lineNo} ${l.status}`).join(", ")}{i.released ? ` · held part released (${i.released.reason})` : ""}</p>
          {:else}<p class="muted small">{tx("None yet.")}</p>{/each}</div>
        <div><h3>{tx("Returns")}</h3>
          {#each shown.returns as r (r.returnId)}<p class="small">{date(r.date)}: line {r.lineNo}, {r.reason}{r.debitNote ? ` · debit note ${inr(r.debitNote.amount)}` : ""}{r.creditNote ? ` · credit note ${r.creditNote.number}` : ""}</p>
          {:else}<p class="muted small">{tx("None.")}</p>{/each}</div>
      </div>
    {/if}
  </section>
{/if}

<style>
  .top { margin-bottom: 20px; }
  .top h1 { margin: 8px 0; }
  .top p { margin: 0; max-width: 72ch; }
  .pad { padding: 20px 22px; }
  .panel { margin-bottom: 16px; }
  .plan { margin-bottom: 16px; }
  .scroll { overflow-x: auto; }
  .grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; align-items: start; margin-top: 12px; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
  .r { text-align: right; }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 12px; }
  .kpis div { display: flex; flex-direction: column; gap: 4px; }
  .item { padding: 10px 0; border-bottom: 1px solid var(--line); }
  .item ul { margin: 4px 0 8px; padding-left: 18px; }
  .inline { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .tabs { display: flex; gap: 6px; flex-wrap: wrap; }
  .tabs button { background: none; border: 1px solid var(--line); border-radius: 999px; padding: 4px 12px; cursor: pointer; color: inherit; font: inherit; }
  .tabs button.on { border-color: var(--text); font-weight: 600; }
  .formgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 12px 14px; margin-top: 12px; }
  .formgrid .full { grid-column: 1 / -1; }
  .formgrid td input { width: 100%; min-width: 5rem; }
  .late { color: var(--clay); }
  .ok { color: var(--sage); display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .error { color: var(--clay); display: flex; gap: 6px; align-items: center; }
  @media (max-width: 980px) { .grid { grid-template-columns: minmax(0, 1fr); } }
</style>
