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
  const items = $derived(v?.items ?? []);
  const locs = $derived((v?.locations ?? []).filter((l) => l.active));
  const name = (id: string) => items.find((i) => i.itemId === id)?.name ?? id;
  const KIND: Record<string, string> = { receipt: "Receipt", issue: "Issue", transfer: "Transfer", return_out: "Return to supplier", return_in: "Customer return", adjust_in: "Count surplus", adjust_out: "Count shortage", produce: "Produced", consume: "Consumed in production" };
  let tab = $state<"receive" | "issue" | "transfer" | "count" | "return" | "nrv" | "produce" | "bom">("receive");
  const TABS = [["receive", "Receive"], ["issue", "Issue"], ["transfer", "Transfer"], ["count", "Count"], ["return", "Return"], ["nrv", "Net realisable value"], ["produce", "Produce"], ["bom", "Bill of materials"]] as const;
  const boms = $derived(v?.boms ?? []);
  const fg = $derived(items);
</script>

<svelte:head><title>{tx("Stock · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{tx("Books")}</div>
  <h1>{tx("Stock")}</h1>
  <p class="muted">{tx("Quantity by item, location and batch, valued at FIFO or weighted-average cost and tied to the inventory accounts in the ledger. Owned stock never goes negative; goods held for others are counted but not valued.")}</p>
</header>

<form method="GET" class="filters panel pad">
  <div class="field"><label for="f-asof">{tx("As of")}</label><input id="f-asof" type="date" name="asOf" value={data.asOf} /></div>
  <button class="btn quiet">{tx("Show")}</button>
</form>

{#if f?.message}<p class="error" role="alert"><Icon name="alert" size={15} /> {f.message}</p>{/if}
{#if f?.done}<p class="ok" role="status"><Icon name="check" size={15} /> {f.done}</p>{/if}
{#if f?.plan}<div class="plan"><PlanCard plan={f.plan} /></div>{/if}

{#if !v}
  <div class="panel pad"><p class="error"><Icon name="alert" size={15} /> {tx("Stock could not be loaded.")}</p></div>
{:else}
  <section class="panel pad">
    <div class="row"><h2>Stock on {date(v.asOf)}</h2>
      <span class="small {v.ties ? 'ok' : 'error'}"><Icon name={v.ties ? "check" : "alert"} size={14} /> {v.ties ? `Agrees to the ledger: ${inr(v.totals.ledger)}` : `Ledger ${inr(v.totals.ledger)}${BigInt(v.totals.untagged) ? `, plus ${inr(v.totals.untagged)} posted to inventory with no item` : ""}`}</span></div>
    {#if v.needsRevaluation.length}
      <form method="POST" action="?/revalue" use:enhance={submit} class="mini warn"><Icon name="alert" size={14} /> {v.needsRevaluation.length} movements are posted at a cost that changed after a backdated movement.
        <input type="date" name="date" value={data.today} aria-label={tx("Post on")} /><button class="btn quiet sm" disabled={busy}>{tx("Recost")}</button></form>
    {/if}
    <div class="scroll"><table class="table">
      <thead><tr><th>{tx("Item")}</th><th>{tx("Method")}</th><th class="r">{tx("Quantity")}</th><th>{tx("Where")}</th><th class="r">{tx("Unit cost")}</th><th class="r">{tx("Cost")}</th><th class="r">{tx("Write-down")}</th><th class="r">{tx("Carrying")}</th><th class="r">{tx("Ledger")}</th></tr></thead>
      <tbody>
        {#each items as i (i.itemId)}
          <tr class:late={i.differs}><td>{i.name} <span class="faint small">{i.itemId}</span>{#if i.heldForOthers !== "0"}<div class="faint small">plus {i.heldForOthers} {i.unit} held for others</div>{/if}</td>
            <td class="small">{i.method === "fifo" ? "FIFO" : "Weighted average"}</td><td class="r num">{i.qty} {i.unit}</td>
            <td class="small">{Object.entries(i.byLocation).map(([l, q]) => `${l} ${q}`).join(", ")}{#if Object.keys(i.byBatch).length}<div class="faint">{Object.entries(i.byBatch).map(([b, q]) => `${b.replace("|", " · ")} ${q}`).join(", ")}</div>{/if}</td>
            <td class="r num">{i.unitCost ? inr(String((BigInt(i.unitCost) + 500n) / 1000n)) : ""}</td><td class="r num">{inr(i.value)}</td><td class="r num">{BigInt(i.provision) ? inr(i.provision) : ""}</td>
            <td class="r num strong">{inr(i.carrying)}</td><td class="r num">{inr(i.ledger)}</td></tr>
        {:else}<tr><td colspan="9" class="muted">{tx("No items yet: add one below.")}</td></tr>{/each}
      </tbody>
      <tfoot><tr><th colspan="5">{tx("Total")}</th><th class="r num">{inr(v.totals.value)}</th><th class="r num">{inr(v.totals.provision)}</th><th></th><th class="r num">{inr(v.totals.ledger)}</th></tr></tfoot>
    </table></div>
  </section>

  <section class="panel pad">
    <div class="tabs" role="tablist">{#each TABS as [k, l] (k)}<button type="button" role="tab" aria-selected={tab === k} class:on={tab === k} onclick={() => (tab = k)}>{l}</button>{/each}</div>
    {#if tab === "receive"}
      <form method="POST" action="?/receive" use:enhance={submit} class="formgrid">
        <div class="field"><label for="m-item">{tx("Item")}</label><select id="m-item" name="itemId">{#each items as i (i.itemId)}<option value={i.itemId}>{i.name}</option>{/each}</select></div>
        <div class="field"><label for="m-qty">{tx("Quantity")}</label><input id="m-qty" name="qty" required inputmode="decimal" /></div>
        <div class="field"><label for="m-unit">{tx("Unit")}</label><input id="m-unit" name="unit" placeholder={tx("base unit")} /></div>
        <div class="field"><label for="m-loc">{tx("Location")}</label><select id="m-loc" name="location">{#each locs as l (l.locationId)}<option value={l.locationId}>{l.name}</option>{/each}</select></div>
        <div class="field"><label for="m-batch">{tx("Batch")}</label><input id="m-batch" name="batch" /></div>
        <div class="field"><label for="m-date">{tx("Date")}</label><input id="m-date" type="date" name="date" value={data.today} /></div>
        <div class="field"><label for="m-own">{tx("Ownership")}</label><select id="m-own" name="owned"><option value="yes">{tx("Ours")}</option><option value="no">{tx("Held for someone else")}</option></select></div>
        <div class="field"><label for="m-val">{forBook(tx("Total cost (₹)"))}</label><input id="m-val" name="value" inputmode="decimal" /></div>
        <div class="field"><label for="m-party">{tx("Supplier id (if billed)")}</label><input id="m-party" name="partyId" /></div>
        <div class="field"><label for="m-ref">{tx("Reference")}</label><input id="m-ref" name="reference" /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Prepare receipt")}</button> <span class="faint small">{tx("Unbilled goods are credited to goods received not invoiced.")}</span></div>
      </form>
    {:else if tab === "issue"}
      <form method="POST" action="?/issue" use:enhance={submit} class="formgrid">
        <div class="field"><label for="i-item">{tx("Item")}</label><select id="i-item" name="itemId">{#each items as i (i.itemId)}<option value={i.itemId}>{i.name}</option>{/each}</select></div>
        <div class="field"><label for="i-qty">{tx("Quantity")}</label><input id="i-qty" name="qty" required inputmode="decimal" /></div>
        <div class="field"><label for="i-unit">{tx("Unit")}</label><input id="i-unit" name="unit" placeholder={tx("base unit")} /></div>
        <div class="field"><label for="i-loc">{tx("Location")}</label><select id="i-loc" name="location">{#each locs as l (l.locationId)}<option value={l.locationId}>{l.name}</option>{/each}</select></div>
        <div class="field"><label for="i-batch">{tx("Batch")}</label><input id="i-batch" name="batch" /></div>
        <div class="field"><label for="i-date">{tx("Date")}</label><input id="i-date" type="date" name="date" value={data.today} /></div>
        <div class="field"><label for="i-acc">{tx("Charge to")}</label><input id="i-acc" name="debitAccount" placeholder={tx("cost of goods sold")} /></div>
        <div class="field"><label for="i-ref">{tx("Reference")}</label><input id="i-ref" name="reference" /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Prepare issue")}</button></div>
      </form>
    {:else if tab === "transfer"}
      <form method="POST" action="?/transfer" use:enhance={submit} class="formgrid">
        <div class="field"><label for="t-item">{tx("Item")}</label><select id="t-item" name="itemId">{#each items as i (i.itemId)}<option value={i.itemId}>{i.name}</option>{/each}</select></div>
        <div class="field"><label for="t-qty">{tx("Quantity")}</label><input id="t-qty" name="qty" required inputmode="decimal" /></div>
        <div class="field"><label for="t-unit">{tx("Unit")}</label><input id="t-unit" name="unit" placeholder={tx("base unit")} /></div>
        <div class="field"><label for="t-from">{tx("From")}</label><select id="t-from" name="from">{#each locs as l (l.locationId)}<option value={l.locationId}>{l.name}</option>{/each}</select></div>
        <div class="field"><label for="t-to">{tx("To")}</label><select id="t-to" name="to">{#each locs as l (l.locationId)}<option value={l.locationId}>{l.name}</option>{/each}</select></div>
        <div class="field"><label for="t-batch">{tx("Batch")}</label><input id="t-batch" name="batch" /></div>
        <div class="field"><label for="t-date">{tx("Date")}</label><input id="t-date" type="date" name="date" value={data.today} /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Transfer")}</button> <span class="faint small">{tx("A transfer moves quantity only: inventory value and profit do not change.")}</span></div>
      </form>
    {:else if tab === "count"}
      <form method="POST" action="?/count" use:enhance={submit} class="formgrid">
        <div class="field"><label for="c-item">{tx("Item")}</label><select id="c-item" name="itemId">{#each items as i (i.itemId)}<option value={i.itemId}>{i.name}</option>{/each}</select></div>
        <div class="field"><label for="c-loc">{tx("Location")}</label><select id="c-loc" name="location">{#each locs as l (l.locationId)}<option value={l.locationId}>{l.name}</option>{/each}</select></div>
        <div class="field"><label for="c-batch">{tx("Batch")}</label><input id="c-batch" name="batch" /></div>
        <div class="field"><label for="c-date">{tx("Counted on")}</label><input id="c-date" type="date" name="date" value={data.today} /></div>
        <div class="field"><label for="c-qty">{tx("Counted")}</label><input id="c-qty" name="qty" required inputmode="decimal" /></div>
        <div class="field"><label for="c-unit">{tx("Unit")}</label><input id="c-unit" name="unit" placeholder={tx("base unit")} /></div>
        <div class="field full"><label for="c-ev">{tx("Evidence")}</label><input id="c-ev" name="evidence" required minlength="3" placeholder={tx("count sheet reference, counters")} /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Record count")}</button> <span class="faint small">{tx("The difference is posted once, approved by someone else.")}</span></div>
      </form>
    {:else if tab === "return"}
      <form method="POST" action="?/return" use:enhance={submit} class="formgrid">
        <div class="field"><label for="r-of">{tx("Receipt or issue")}</label><select id="r-of" name="ofMove">{#each v.moves.filter((m) => (m.kind === "receipt" || m.kind === "issue") && m.owned) as m (m.moveId)}<option value={m.moveId}>{KIND[m.kind]} · {name(m.itemId)} · {m.qty} · {date(m.date)}</option>{/each}</select></div>
        <div class="field"><label for="r-qty">{tx("Quantity (base unit)")}</label><input id="r-qty" name="qty" required inputmode="decimal" /></div>
        <div class="field"><label for="r-date">{tx("Date")}</label><input id="r-date" type="date" name="date" value={data.today} /></div>
        <div class="field"><label for="r-party">{tx("Party id (if billed)")}</label><input id="r-party" name="partyId" /></div>
        <div class="field full"><label for="r-why">{tx("Reason")}</label><input id="r-why" name="reason" required minlength="3" /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Prepare return")}</button></div>
      </form>
    {:else if tab === "produce"}
      <form method="POST" action="?/produce" use:enhance={submit} class="formgrid">
        <div class="field"><label for="p-bom">{tx("Bill of materials")}</label><select id="p-bom" name="bomId">{#each boms as b (b.bomId)}<option value={b.bomId}>{b.outputName} (v{b.version}, {b.outputQty} a batch)</option>{/each}</select></div>
        <div class="field"><label for="p-qty">{tx("Quantity made")}</label><input id="p-qty" name="qty" required inputmode="decimal" /></div>
        <div class="field"><label for="p-loc">{tx("Put finished goods at")}</label><select id="p-loc" name="location">{#each locs as l (l.locationId)}<option value={l.locationId}>{l.name}</option>{/each}</select></div>
        <div class="field"><label for="p-from">{tx("Draw components from")}</label><select id="p-from" name="componentLocation"><option value="">{tx("Same location")}</option>{#each locs as l (l.locationId)}<option value={l.locationId}>{l.name}</option>{/each}</select></div>
        <div class="field"><label for="p-batch">{tx("Batch")}</label><input id="p-batch" name="batch" /></div>
        <div class="field"><label for="p-date">{tx("Date")}</label><input id="p-date" type="date" name="date" value={data.today} /></div>
        <div class="field"><label for="p-conv">{forBook(tx("Conversion cost (₹)"))}</label><input id="p-conv" name="conversionCost" inputmode="decimal" placeholder={tx("the bill's standard")} /></div>
        <div class="field"><label for="p-ref">{tx("Job or reference")}</label><input id="p-ref" name="reference" /></div>
        <div class="field full"><label for="p-act">{tx("Actual usage where it differs (item name:quantity, one a line)")}</label><textarea id="p-act" name="actual" rows="2"></textarea></div>
        <div class="full"><button class="btn primary" disabled={busy || !boms.length}>{tx("Prepare production")}</button> <span class="faint small">{tx("Components at cost through work in progress, conversion absorbed, by-products at net realisable value, finished goods at the rest.")}</span></div>
      </form>
    {:else if tab === "bom"}
      <form method="POST" action="?/bom" use:enhance={submit} class="formgrid">
        <div class="field"><label for="b-out">{tx("Finished good")}</label><select id="b-out" name="outputItemId">{#each fg as i (i.itemId)}<option value={i.itemId}>{i.name}</option>{/each}</select></div>
        <div class="field"><label for="b-qty">{tx("For a batch of")}</label><input id="b-qty" name="outputQty" required inputmode="decimal" value="1" /></div>
        <div class="field"><label for="b-from">{tx("Effective from")}</label><input id="b-from" type="date" name="effectiveFrom" value={data.today} /></div>
        <div class="field"><label for="b-conv">{forBook(tx("Conversion cost a batch (₹)"))}</label><input id="b-conv" name="conversionCost" inputmode="decimal" placeholder={tx("labour and overheads")} /></div>
        <div class="field full"><label for="b-comp">{tx("Components (item name:quantity, one a line)")}</label><textarea id="b-comp" name="components" rows="3" required></textarea></div>
        <div class="field full"><label for="b-bp">{forBook(tx("By-products and scrap (item name:quantity:₹ a unit)"))}</label><textarea id="b-bp" name="byProducts" rows="2"></textarea></div>
        <div class="field full"><label for="b-note">{tx("Note")}</label><input id="b-note" name="note" /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Save bill of materials")}</button> <span class="faint small">{tx("Saving again for the same item adds a version from its date; earlier production keeps the version it used.")}</span></div>
      </form>
      {#if boms.length}
        <div class="scroll"><table class="table">
          <thead><tr><th>{tx("Finished good")}</th><th>{tx("Version")}</th><th>{tx("Batch")}</th><th>{tx("Components")}</th><th>{tx("By-products")}</th><th class="r">{tx("Conversion")}</th></tr></thead>
          <tbody>{#each boms as b (b.bomId)}<tr><td>{b.outputName}<div class="faint small">{b.bomId}</div></td><td>v{b.version} of {b.versions} · from {date(b.effectiveFrom)}</td><td class="num">{b.outputQty}</td>
            <td class="small">{b.components.map((c) => `${c.name} ${c.qty}`).join(", ")}</td><td class="small">{b.byProducts.map((c) => `${c.name} ${c.qty}`).join(", ")}</td><td class="r num">{inr(b.conversionCost)}</td></tr>{/each}</tbody>
        </table></div>
      {/if}
    {:else}
      <form method="POST" action="?/nrv" use:enhance={submit} class="formgrid">
        <div class="field"><label for="n-item">{tx("Item")}</label><select id="n-item" name="itemId">{#each items as i (i.itemId)}<option value={i.itemId}>{i.name}</option>{/each}</select></div>
        <div class="field"><label for="n-nrv">{forBook(tx("Net realisable value of all of it (₹)"))}</label><input id="n-nrv" name="nrv" required inputmode="decimal" /></div>
        <div class="field"><label for="n-date">{tx("Date")}</label><input id="n-date" type="date" name="date" value={data.today} /></div>
        <div class="field full"><label for="n-why">{tx("Basis")}</label><input id="n-why" name="reason" required minlength="3" placeholder={tx("selling prices after the date, less costs to sell")} /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Prepare write-down")}</button></div>
      </form>
    {/if}
  </section>

  <div class="grid">
    <section class="panel pad">
      <h2>Roll-forward {date(data.from)} to {date(data.asOf)}</h2>
      <div class="scroll"><table class="table">
        <thead><tr><th>{tx("Item")}</th><th class="r">{tx("Opening")}</th><th class="r">{tx("In")}</th><th class="r">{tx("Out")}</th><th class="r">{tx("Adjusted")}</th><th class="r">{tx("Closing")}</th></tr></thead>
        <tbody>{#each data.movement?.items ?? [] as r (r.itemId)}
          <tr class:late={!r.ties}><td>{r.name}</td><td class="r num">{r.opening.qty}<div class="faint">{inr(r.opening.value)}</div></td>
            <td class="r num">{r.movements.receipts.qty}<div class="faint">{inr(String(BigInt(r.movements.receipts.value) + BigInt(r.movements.returnsIn.value)))}</div></td>
            <td class="r num">{r.movements.issues.qty}<div class="faint">{inr(String(BigInt(r.movements.issues.value) + BigInt(r.movements.returnsOut.value)))}</div></td>
            <td class="r num">{r.movements.adjustments.qty}<div class="faint">{inr(r.movements.adjustments.value)}</div></td>
            <td class="r num strong">{r.closing.qty}<div class="faint">{inr(r.closing.value)}</div></td></tr>{/each}</tbody>
      </table></div>
    </section>
    <section class="panel pad">
      <h2>{tx("Counts")}</h2>
      {#each v.counts as c (c.countId)}
        <div class="item"><div class="row"><span>{name(c.itemId)} at {c.location}{c.batch ? ` · ${c.batch}` : ""} · {date(c.date)}</span><span class="num" class:bad={c.variance !== "0"}>{c.variance === "0" ? "agrees" : c.variance}</span></div>
          <p class="faint small">Counted {c.countedQty}, ledger {c.systemQty}, by {c.by}. {c.evidence}{c.posted ? ` · posted by ${c.posted.by}` : ""}</p>
          {#if !c.posted}<form method="POST" action="?/postCount" use:enhance={submit} class="mini"><input type="hidden" name="countId" value={c.countId} /><button class="btn quiet sm" disabled={busy}>{tx("Prepare posting")}</button></form>{/if}</div>
      {:else}<p class="muted">{tx("No counts recorded.")}</p>{/each}
    </section>
  </div>

  {#if (v.productions ?? []).length}
    <section class="panel pad">
      <h2>{tx("Production")}</h2>
      <div class="scroll"><table class="table">
        <thead><tr><th>{tx("Date")}</th><th>{tx("Finished good")}</th><th class="r">{tx("Made")}</th><th class="r">{tx("Materials")}</th><th class="r">{tx("Conversion")}</th><th class="r">{tx("By-products")}</th><th class="r">{tx("Value")}</th><th>{tx("Usage against the bill")}</th></tr></thead>
        <tbody>{#each v.productions ?? [] as r (r.runId)}<tr><td>{date(r.date)}</td><td>{r.outputName} <span class="faint small">v{r.version}{r.reference ? ` · ${r.reference}` : ""}</span></td><td class="r num">{r.qty}</td>
          <td class="r num">{inr(r.materials)}</td><td class="r num">{inr(r.conversion)}</td><td class="r num">{BigInt(r.byProducts) ? inr(r.byProducts) : ""}</td><td class="r num strong">{inr(r.value)}</td>
          <td class="small">{r.components.filter((c) => c.variance !== "0").map((c) => `${c.name} ${c.variance.startsWith("-") ? c.variance : `+${c.variance}`}`).join(", ") || "as the bill"}</td></tr>{/each}</tbody>
      </table></div>
    </section>
  {/if}

  <div class="grid">
    <section class="panel pad">
      <h2>{tx("Recent movements")}</h2>
      <div class="scroll"><table class="table">
        <thead><tr><th>{tx("Date")}</th><th>{tx("Movement")}</th><th>{tx("Item")}</th><th class="r">{tx("Quantity")}</th><th>{tx("Where")}</th><th class="r">{tx("Value")}</th></tr></thead>
        <tbody>{#each v.moves.slice(0, 40) as m (m.moveId)}<tr><td>{date(m.date)}</td><td>{KIND[m.kind] ?? m.kind}{m.owned ? "" : " (not ours)"}</td><td>{name(m.itemId)}</td><td class="r num">{m.qty}</td>
          <td class="small">{m.location}{m.toLocation ? ` → ${m.toLocation}` : ""}{m.batch ? ` · ${m.batch}` : ""}</td><td class="r num">{m.value ? inr(m.value) : ""}</td></tr>{/each}</tbody>
      </table></div>
    </section>
    <section class="panel pad">
      <h2>{tx("Items and locations")}</h2>
      <form method="POST" action="?/item" use:enhance={submit} class="formgrid">
        <div class="field"><label for="x-name">{tx("Item name")}</label><input id="x-name" name="name" required minlength="2" /></div>
        <div class="field"><label for="x-unit">{tx("Base unit")}</label><input id="x-unit" name="baseUnit" required placeholder={tx("nos, kg, m")} /></div>
        <div class="field"><label for="x-units">{tx("Other units")}</label><input id="x-units" name="units" placeholder={tx("box:12")} /></div>
        <div class="field"><label for="x-method">{tx("Cost formula")}</label><select id="x-method" name="method"><option value="fifo">{tx("FIFO")}</option><option value="wavg">{tx("Weighted average")}</option></select></div>
        <div class="field"><label for="x-cat">{tx("Kind")}</label><select id="x-cat" name="category"><option value="stock_in_trade">{tx("Stock-in-trade")}</option><option value="raw_material">{tx("Raw material")}</option><option value="finished_goods">{tx("Finished goods")}</option><option value="stores">{tx("Stores and spares")}</option><option value="other">{tx("Other")}</option></select></div>
        <div class="field"><label for="x-batch">{tx("Batches")}</label><select id="x-batch" name="batch"><option value="no">{tx("Not tracked")}</option><option value="yes">{tx("Tracked")}</option></select></div>
        <div class="full"><button class="btn quiet" disabled={busy}>{tx("Save item")}</button></div>
      </form>
      <form method="POST" action="?/location" use:enhance={submit} class="formgrid">
        <div class="field"><label for="l-id">{tx("Location code")}</label><input id="l-id" name="locationId" required /></div>
        <div class="field"><label for="l-name">{tx("Name")}</label><input id="l-name" name="name" required minlength="2" /></div>
        <div class="full"><button class="btn quiet" disabled={busy}>{tx("Save location")}</button></div>
      </form>
      <p class="faint small">Locations: {locs.map((l) => `${l.locationId} (${l.name})`).join(", ") || "none yet"}. Finished goods are made under a bill of materials on the Produce tab.</p>
    </section>
  </div>
{/if}

<style>
  .top { margin-bottom: 20px; }
  .top h1 { margin: 8px 0; }
  .top p { margin: 0; max-width: 72ch; }
  .pad { padding: var(--card-pad); }
  .panel { margin-bottom: 16px; }
  .plan { margin-bottom: 16px; }
  .filters { display: flex; gap: 12px; align-items: end; flex-wrap: wrap; }
  .scroll { overflow-x: auto; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 31rem), 1fr)); gap: var(--gap); align-items: start; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
  .r { text-align: right; }
  .mini { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin: 6px 0; }
  .warn { color: var(--clay); }
  .item { padding: 10px 0; border-bottom: 1px solid var(--line); }
  .item p { margin: 4px 0; }
  .tabs { display: flex; gap: 6px; flex-wrap: wrap; }
  .tabs button { background: none; border: 1px solid var(--line); border-radius: 999px; padding: 4px 12px; cursor: pointer; color: inherit; font: inherit; }
  .tabs button.on { border-color: var(--text); font-weight: 600; }
  .formgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 12px 14px; margin-top: 12px; }
  .formgrid .full { grid-column: 1 / -1; }
  .bad { color: var(--clay); }
  tr.late td { color: var(--clay); }
  .ok { color: var(--sage); display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .error { color: var(--clay); display: flex; gap: 6px; align-items: center; }
</style>
