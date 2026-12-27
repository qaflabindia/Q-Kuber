<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  import { enhance } from "$app/forms";
  import Icon from "$lib/components/Icon.svelte";
  import PlanCard from "$lib/components/PlanCard.svelte";
  import { date, inr } from "$lib/format";
  import type { Plan } from "$lib/server/api";

  let { data, form } = $props();
  const f = $derived(form as { plan?: Plan; done?: string; message?: string } | null);
  let busy = $state(false);
  const submit = () => { busy = true; return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => { busy = false; await update({ reset: false }); }; };
  const v = $derived(data.view);
  const cfg = $derived(v?.settings ?? null);
  const live = $derived((v?.invoices ?? []).filter((i) => i.status !== "cancelled"));
  const tax = (x: { cgst: string; sgst: string; igst: string }) => String(BigInt(x.cgst) + BigInt(x.sgst) + BigInt(x.igst));
  const STATUS: Record<string, string> = { open: "Open", part_settled: "Part paid", settled: "Settled", cancelled: "Cancelled" };
  const SUPPLY: Record<string, string> = { domestic: "Domestic", export_lut: "Export under LUT", export_igst: "Export with IGST", sez_lut: "SEZ under LUT", sez_igst: "SEZ with IGST" };
  const STATES: [string, string][] = [["01", "Jammu and Kashmir"], ["02", "Himachal Pradesh"], ["03", "Punjab"], ["04", "Chandigarh"], ["05", "Uttarakhand"], ["06", "Haryana"], ["07", "Delhi"], ["08", "Rajasthan"],
    ["09", "Uttar Pradesh"], ["10", "Bihar"], ["11", "Sikkim"], ["12", "Arunachal Pradesh"], ["13", "Nagaland"], ["14", "Manipur"], ["15", "Mizoram"], ["16", "Tripura"], ["17", "Meghalaya"], ["18", "Assam"],
    ["19", "West Bengal"], ["20", "Jharkhand"], ["21", "Odisha"], ["22", "Chhattisgarh"], ["23", "Madhya Pradesh"], ["24", "Gujarat"], ["26", "Dadra and Nagar Haveli and Daman and Diu"], ["27", "Maharashtra"],
    ["29", "Karnataka"], ["30", "Goa"], ["31", "Lakshadweep"], ["32", "Kerala"], ["33", "Tamil Nadu"], ["34", "Puducherry"], ["35", "Andaman and Nicobar Islands"], ["36", "Telangana"], ["37", "Andhra Pradesh"],
    ["38", "Ladakh"], ["97", "Other Territory"]];
  const stateName = (c: string) => (c === "96" ? "Outside India" : STATES.find(([k]) => k === c)?.[1] ?? c);
  let tab = $state<"invoice" | "credit" | "cancel" | "contract" | "settings">("invoice");
  const TABS = [["invoice", "Invoice"], ["credit", "Credit note"], ["cancel", "Cancel"], ["contract", "Revenue contract"], ["settings", "GST settings"]] as const;
  const BASIS: Record<string, string> = { point_in_time: "At a point in time", straight_line: "Evenly over the period", milestone: "By milestones" };
  const CSTATUS: Record<string, string> = { awaiting_approval: "Awaiting approval", active: "Active", complete: "Complete" };
  let basis = $state("straight_line");
  $effect(() => { if (v && !cfg) tab = "settings"; });
  const pct = (bp: number | null) => (bp === null ? "" : `${(bp / 100).toFixed(1)}%`);
</script>

<svelte:head><title>{t("Sales · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{t("Cash & close")}</div>
  <h1>{t("Sales")}</h1>
  <p class="muted">{t("GST tax invoices numbered without gaps in each financial year. CGST and SGST within your state, IGST between states; stock items leave stock at cost on the same entry. Credit notes and cancellations bring goods back and reverse the tax once.")}</p>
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
  <div class="panel pad"><p class="error"><Icon name="alert" size={15} /> {t("Sales could not be loaded.")}</p></div>
{:else}
  <section class="panel pad">
    <div class="tabs" role="tablist">{#each TABS as [k, l] (k)}<button type="button" role="tab" aria-selected={tab === k} class:on={tab === k} onclick={() => (tab = k)}>{l}</button>{/each}</div>
    {#if tab === "invoice"}
      {#if !cfg}<p class="warn small"><Icon name="alert" size={14} /> {t("Save the GST settings first.")}</p>{/if}
      <form method="POST" action="?/invoice" use:enhance={submit} class="formgrid">
        <div class="field"><label for="i-party">{t("Customer id")}</label><input id="i-party" name="partyId" required /></div>
        <div class="field"><label for="i-date">{t("Date")}</label><input id="i-date" type="date" name="date" value={data.today} /></div>
        <div class="field"><label for="i-due">{t("Due")}</label><input id="i-due" type="date" name="dueDate" /></div>
        <div class="field"><label for="i-type">{t("Supply")}</label><select id="i-type" name="supplyType">{#each Object.entries(SUPPLY) as [k, l] (k)}<option value={k}>{l}</option>{/each}</select></div>
        <div class="field"><label for="i-pos">{t("Place of supply")}</label><select id="i-pos" name="placeOfSupply"><option value="">{t("From the customer's GSTIN")}</option>{#each STATES as [c, n] (c)}<option value={c}>{c} {n}</option>{/each}</select></div>
        <div class="field"><label for="i-ref">{t("Customer's order")}</label><input id="i-ref" name="reference" /></div>
        {#if data.contracts.length}<div class="field"><label for="i-contract">{t("Under contract")}</label><select id="i-contract" name="contractId"><option value="">{t("None: revenue on issue")}</option>{#each data.contracts as c (c.contractId)}<option value={c.contractId}>{c.contractId} · {c.title}</option>{/each}</select></div>{/if}
        <div class="field full"><label for="i-lines">{t("Lines: item (or -), description, HSN/SAC, quantity, price, GST %, discount ₹, location")}</label>
          <textarea id="i-lines" name="lines" rows="4" required placeholder={"Widget, Widget 10mm, 84713010, 10, 150.25, 18, 50, W1\n-, Installation, 998729, 1, 500, 18"}></textarea></div>
        <div class="full"><button class="btn primary" disabled={busy || !cfg}>{t("Prepare invoice")}</button> <span class="faint small">{t("Someone other than you approves it; the number is taken then.")}</span></div>
      </form>
      {#if data.items.length}<p class="faint small">Stock: {data.items.map((i) => `${i.name} ${i.qty} ${i.unit}`).join(", ")}. Locations: {data.locations.map((l) => l.locationId).join(", ")}.</p>{/if}
    {:else if tab === "credit"}
      <form method="POST" action="?/creditNote" use:enhance={submit} class="formgrid">
        <div class="field"><label for="c-inv">{t("Invoice")}</label><select id="c-inv" name="invoiceId">{#each live as i (i.invoiceId)}<option value={i.invoiceId}>{i.number} · {i.customerName} · {inr(i.total)}</option>{/each}</select></div>
        <div class="field"><label for="c-kind">{t("Kind")}</label><select id="c-kind" name="kind"><option value="return">{t("Goods returned")}</option><option value="price">{t("Price reduction")}</option><option value="other">{t("Other")}</option></select></div>
        <div class="field"><label for="c-date">{t("Date")}</label><input id="c-date" type="date" name="date" value={data.today} /></div>
        <div class="field"><label for="c-loc">{t("Return to")}</label><select id="c-loc" name="location"><option value="">{t("Where it left from")}</option>{#each data.locations as l (l.locationId)}<option value={l.locationId}>{l.name}</option>{/each}</select></div>
        <div class="field full"><label for="c-lines">{t("Lines: invoice line number, quantity returned (or -), amount reduced ₹")}</label><textarea id="c-lines" name="lines" rows="3" required placeholder={"1, 4\n2, -, 100"}></textarea></div>
        <div class="field full"><label for="c-why">{t("Reason")}</label><input id="c-why" name="reason" required minlength="3" /></div>
        <div class="full"><button class="btn primary" disabled={busy || !live.length}>{t("Prepare credit note")}</button></div>
      </form>
    {:else if tab === "cancel"}
      <form method="POST" action="?/cancel" use:enhance={submit} class="formgrid">
        <div class="field"><label for="x-inv">{t("Invoice")}</label><select id="x-inv" name="invoiceId">{#each live.filter((i) => i.status === "open") as i (i.invoiceId)}<option value={i.invoiceId}>{i.number} · {i.customerName} · {inr(i.total)}</option>{/each}</select></div>
        <div class="field"><label for="x-date">{t("Date")}</label><input id="x-date" type="date" name="date" value={data.today} /></div>
        <div class="field full"><label for="x-why">{t("Reason")}</label><input id="x-why" name="reason" required minlength="3" /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{t("Prepare cancellation")}</button> <span class="faint small">{t("Only an invoice with nothing received or credited against it. Its number stays, marked cancelled.")}</span></div>
      </form>
    {:else if tab === "contract"}
      <p class="faint small">{t("Billing and earning are separate. An invoice under a contract goes to the contract liability; revenue is recognised as each obligation is satisfied. You choose how it is earned and say why; someone else approves that before it earns anything.")}</p>
      <form method="POST" action="?/contract" use:enhance={submit} class="formgrid">
        <div class="field"><label for="k-id">{t("Contract id")}</label><input id="k-id" name="contractId" required placeholder={t("AMC-2026-01")} /></div>
        <div class="field"><label for="k-party">{t("Customer id")}</label><input id="k-party" name="partyId" required /></div>
        <div class="field"><label for="k-title">{t("Title")}</label><input id="k-title" name="title" required minlength="2" /></div>
        <div class="field"><label for="k-ref">{t("Customer's PO")}</label><input id="k-ref" name="reference" /></div>
        <div class="field"><label for="k-start">{t("Starts")}</label><input id="k-start" type="date" name="start" required value={data.today} /></div>
        <div class="field"><label for="k-end">{t("Ends")}</label><input id="k-end" type="date" name="end" required /></div>
        <div class="field"><label for="k-ob">{t("What is promised")}</label><input id="k-ob" name="obligation" placeholder={t("the service or goods")} /></div>
        <div class="field"><label for="k-price">{t("Price excl. GST (₹)")}</label><input id="k-price" name="price" inputmode="decimal" required /></div>
        <div class="field"><label for="k-basis">{t("Earned")}</label><select id="k-basis" name="basis" bind:value={basis}>{#each Object.entries(BASIS) as [k, l] (k)}<option value={k}>{l}</option>{/each}</select></div>
        {#if basis !== "straight_line"}<div class="field"><label for="k-due">{t("Expected by")}</label><input id="k-due" type="date" name="due" /></div>{/if}
        <div class="field"><label for="k-rev">{t("Revenue account")}</label><input id="k-rev" name="revenueAccount" value="SALESSVC" /></div>
        {#if basis === "milestone"}<div class="field full"><label for="k-ms">{t("Milestones, one per line: description: amount ₹ (they must add up to the price)")}</label><textarea id="k-ms" name="milestones" rows="3" placeholder={"Design sign-off: 40000\nGo-live: 60000"}></textarea></div>{/if}
        <div class="field full"><label for="k-why">{t("Why this basis")}</label><input id="k-why" name="basisNote" required minlength="3" placeholder={t("e.g. a service delivered evenly over the year")} /></div>
        <div class="field"><label for="k-bill">{t("Billing terms")}</label><input id="k-bill" name="billingTerms" placeholder={t("e.g. annual in advance")} /></div>
        <div class="field"><label for="k-acc">{t("Acceptance terms")}</label><input id="k-acc" name="acceptanceTerms" /></div>
        <div class="full"><button class="btn primary" disabled={busy || !data.canDefine}>{t("Record contract")}</button></div>
      </form>
    {:else}
      <form method="POST" action="?/settings" use:enhance={submit} class="formgrid">
        <div class="field"><label for="s-name">{t("Legal name")}</label><input id="s-name" name="legalName" required value={cfg?.legalName ?? ""} /></div>
        <div class="field"><label for="s-gstin">{t("GSTIN")}</label><input id="s-gstin" name="gstin" value={cfg?.gstin ?? ""} placeholder={t("blank if not registered")} /></div>
        <div class="field"><label for="s-state">{t("State")}</label><select id="s-state" name="stateCode">{#each STATES as [c, n] (c)}<option value={c} selected={cfg?.stateCode === c}>{c} {n}</option>{/each}</select></div>
        <div class="field"><label for="s-inv">{t("Invoice prefix")}</label><input id="s-inv" name="invoicePrefix" value={cfg?.invoicePrefix ?? "INV"} maxlength="5" /></div>
        <div class="field"><label for="s-cn">{t("Credit note prefix")}</label><input id="s-cn" name="creditNotePrefix" value={cfg?.creditNotePrefix ?? "CN"} maxlength="5" /></div>
        <div class="field"><label for="s-ei">{t("E-invoicing")}</label><select id="s-ei" name="einvoice"><option value="no">{t("Not required")}</option><option value="yes" selected={cfg?.einvoice}>{t("Required (record IRNs)")}</option></select></div>
        <div class="field"><label for="s-hsn">{t("HSN digits")}</label><select id="s-hsn" name="hsnDigits"><option value="4">{t("4 (turnover up to ₹5 crore)")}</option><option value="6" selected={cfg?.hsnDigits === 6}>{t("6 (above ₹5 crore)")}</option></select></div>
        <div class="field"><label for="s-round">{t("Round totals")}</label><select id="s-round" name="roundOff"><option value="yes">{t("To the rupee")}</option><option value="no" selected={cfg ? !cfg.roundOff : false}>{t("No")}</option></select></div>
        <div class="field"><label for="s-recv">{t("Receivables account")}</label><input id="s-recv" name="receivableAccount" value={cfg?.receivableAccount ?? "DEBTORS"} /></div>
        <div class="field"><label for="s-rev">{t("Revenue account (goods)")}</label><input id="s-rev" name="revenueAccount" value={cfg?.revenueAccount ?? "SALES"} /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{t("Save settings")}</button> <span class="faint small">Numbers look like {cfg?.invoicePrefix ?? "INV"}/26-27/0001 and restart each 1 April.</span></div>
      </form>
    {/if}
  </section>

  {#if data.contracts.length}
    <section class="panel pad">
      <div class="row"><h2>Revenue contracts at {date(data.to)}</h2>
        <form method="POST" action="?/recognise" use:enhance={submit} class="mini"><input type="date" name="asOf" value={data.to} aria-label={t("Recognise up to")} /><button class="btn quiet sm" disabled={busy}>{t("Prepare revenue recognition")}</button></form></div>
      <div class="scroll"><table class="table">
        <thead><tr><th>{t("Contract")}</th><th>{t("Basis")}</th><th class="r">{t("Price")}</th><th class="r">{t("Billed")}</th><th class="r">{t("Earned")}</th><th class="r">{t("Recognised")}</th><th class="r">{t("Deferred")}</th><th class="r">{t("Unbilled")}</th><th>{t("Status")}</th></tr></thead>
        <tbody>{#each data.contracts as c (c.contractId)}
          <tr><td class="strong">{c.contractId}<div class="faint small">{c.title} · {c.partyId} · {date(c.start)} to {date(c.end)}</div></td>
            <td class="small">{c.obligations.map((o) => BASIS[o.basis]).join(", ")}<div class="faint small">{c.basisNote}</div></td>
            <td class="r num">{inr(c.total)}</td><td class="r num">{inr(c.billed)}</td><td class="r num">{inr(c.earned)}</td><td class="r num">{inr(c.recognised)}</td>
            <td class="r num">{BigInt(c.liability) ? inr(c.liability) : ""}</td><td class="r num">{BigInt(c.asset) ? inr(c.asset) : ""}</td>
            <td class="small">{CSTATUS[c.status]}{c.approvedBy ? ` · approved by ${c.approvedBy}` : ""}
              {#each c.obligationsEarned.filter((o) => o.review) as o (o.obligationId)}<div class="error small">Review: {o.review}</div>{/each}</td></tr>
          <tr class="sub"><td colspan="9">
            <div class="faint small">{#each c.obligationsEarned as o (o.obligationId)}{o.description}: {o.basisText}. {/each}</div>
            <div class="mini">
              {#if !c.approvedBy && data.canApprove && c.by !== data.principal}
                <form method="POST" action="?/approveContract" use:enhance={submit} class="mini"><input type="hidden" name="contractId" value={c.contractId} /><input name="note" placeholder={t("Note (optional)")} aria-label={t("Approval note")} /><button class="btn quiet sm" disabled={busy}>{t("Approve basis")}</button></form>
              {:else if !c.approvedBy}<span class="faint small">Awaiting approval by someone other than {c.by}.</span>{/if}
              {#if data.canDefine && c.obligations.some((o) => o.basis !== "straight_line")}
                <form method="POST" action="?/evidence" use:enhance={submit} class="mini"><input type="hidden" name="contractId" value={c.contractId} />
                  <select name="target" aria-label={t("What was satisfied")}>{#each c.obligations.filter((o) => o.basis !== "straight_line") as o (o.obligationId)}
                    {#if o.basis === "milestone"}{#each o.milestones.filter((m) => !c.evidence.some((e) => e.milestoneId === m.milestoneId)) as m (m.milestoneId)}<option value={`${o.obligationId}|${m.milestoneId}`}>{o.description}: {m.description}</option>{/each}
                    {:else if !c.evidence.some((e) => e.obligationId === o.obligationId)}<option value={o.obligationId}>{o.description}</option>{/if}{/each}</select>
                  <select name="kind" aria-label={t("Kind of evidence")}><option value="delivery">{t("Delivered")}</option><option value="acceptance">{t("Accepted")}</option></select>
                  <input type="date" name="date" value={data.today} aria-label={t("Date")} /><input name="evidence" required minlength="3" placeholder={t("Delivery note, acceptance email, sign-off")} aria-label={t("Evidence")} />
                  <button class="btn quiet sm" disabled={busy}>{t("Record evidence")}</button></form>
              {/if}
            </div></td></tr>
        {/each}</tbody>
      </table></div>
    </section>
  {/if}

  {#if v.irnPending.length}
    <section class="panel pad">
      <h2>{t("E-invoice IRN pending")}</h2>
      {#each v.irnPending as d (d.docId)}
        <form method="POST" action="?/irn" use:enhance={submit} class="mini"><span class="strong">{d.number}</span> <span class="faint small">{date(d.date)} · {inr(d.total)}</span>
          <input type="hidden" name="docId" value={d.docId} /><input name="irn" placeholder={t("IRN (64 characters)")} required size="30" aria-label={t("IRN")} /><input name="ackNo" placeholder={t("Ack no.")} required size="12" aria-label={t("Acknowledgement number")} />
          <input type="date" name="ackDate" value={d.date} aria-label={t("Acknowledgement date")} /><button class="btn quiet sm" disabled={busy}>{t("Record IRN")}</button></form>
      {/each}
    </section>
  {/if}

  <section class="panel pad">
    <div class="row"><h2>Invoices {date(v.from)} to {date(v.to)}</h2><span class="small">Invoiced {inr(v.totals.invoiced)} · credited {inr(v.totals.credited)} · open {inr(v.totals.open)}</span></div>
    <div class="scroll"><table class="table">
      <thead><tr><th>{t("Number")}</th><th>{t("Date")}</th><th>{t("Customer")}</th><th>{t("Place of supply")}</th><th class="r">{t("Taxable")}</th><th class="r">{t("Tax")}</th><th class="r">{t("Total")}</th><th class="r">{t("Open")}</th><th>{t("Status")}</th></tr></thead>
      <tbody>{#each v.invoices.filter((i) => i.date >= v.from && i.date <= v.to) as i (i.invoiceId)}
        <tr class:late={i.status === "cancelled"}><td class="strong">{i.number}{#if i.irnStatus === "pending"}<div class="faint small">{t("IRN pending")}</div>{/if}</td><td>{date(i.date)}</td>
          <td>{i.customerName}<div class="faint small">{i.customerGstin ?? "unregistered"}</div></td><td class="small">{stateName(i.placeOfSupply)}{i.supplyType !== "domestic" ? ` · ${SUPPLY[i.supplyType]}` : ""}</td>
          <td class="r num">{inr(i.taxable)}</td><td class="r num">{inr(tax(i))}<div class="faint small">{i.interState ? "IGST" : "CGST + SGST"}</div></td><td class="r num strong">{inr(i.total)}</td>
          <td class="r num">{BigInt(i.open) ? inr(i.open) : ""}</td><td class="small">{STATUS[i.status]}{i.cancelled ? `: ${i.cancelled.reason}` : ""}</td></tr>
      {:else}<tr><td colspan="9" class="muted">{t("No invoices in this period.")}</td></tr>{/each}</tbody>
    </table></div>
  </section>

  <div class="grid">
    <section class="panel pad">
      <h2>{t("GST on outward supplies")}</h2>
      <p class="small {v.gst.ties ? 'ok' : 'error'}"><Icon name={v.gst.ties ? "check" : "alert"} size={14} /> Output tax {inr(v.gst.outputTax)}{v.gst.ties ? ", agrees to the output tax accounts" : `; the ledger shows ${inr(v.gst.glOutput)}`}</p>
      <div class="scroll"><table class="table">
        <thead><tr><th>{t("Section")}</th><th class="r">{t("Count")}</th><th class="r">{t("Taxable")}</th><th class="r">{t("IGST")}</th><th class="r">{t("CGST")}</th><th class="r">{t("SGST")}</th></tr></thead>
        <tbody>{#each [["B2B", v.gst.b2b], ["B2C large (inter-state)", v.gst.b2cl], ["B2C others", v.gst.b2cs], ["Exports", v.gst.exports], ["SEZ", v.gst.sez], ["Credit notes", v.gst.creditNotes]] as const as [l, x] (l)}
          <tr><td>{l}</td><td class="r num">{x.count}</td><td class="r num">{inr(x.taxable)}</td><td class="r num">{inr(x.igst)}</td><td class="r num">{inr(x.cgst)}</td><td class="r num">{inr(x.sgst)}</td></tr>{/each}</tbody>
      </table></div>
      {#if v.gst.hsn.length}
        <h3>{t("HSN summary")}</h3>
        <div class="scroll"><table class="table">
          <thead><tr><th>{t("HSN/SAC")}</th><th class="r">{t("Rate")}</th><th class="r">{t("Quantity")}</th><th class="r">{t("Taxable")}</th><th class="r">{t("Tax")}</th></tr></thead>
          <tbody>{#each v.gst.hsn as h (`${h.hsn}|${h.rateBp}`)}<tr><td>{h.hsn}</td><td class="r">{pct(h.rateBp)}</td><td class="r num">{h.qty}</td><td class="r num">{inr(h.taxable)}</td><td class="r num">{inr(tax(h))}</td></tr>{/each}</tbody>
        </table></div>
      {/if}
      {#if v.gst.documents.invoices}<p class="faint small">Documents issued: invoices {v.gst.documents.invoices.from} to {v.gst.documents.invoices.to} ({v.gst.documents.invoices.total}, {v.gst.documents.invoices.cancelled} cancelled){#if v.gst.documents.creditNotes}; credit notes {v.gst.documents.creditNotes.from} to {v.gst.documents.creditNotes.to}{/if}.</p>{/if}
    </section>
    <section class="panel pad">
      <h2>{t("Gross margin by item")}</h2>
      <div class="scroll"><table class="table">
        <thead><tr><th>{t("Item")}</th><th class="r">{t("Sold")}</th><th class="r">{t("Revenue")}</th><th class="r">{t("Cost")}</th><th class="r">{t("Margin")}</th></tr></thead>
        <tbody>{#each v.margin as m (m.itemId)}<tr><td>{m.name}</td><td class="r num">{m.qty}</td><td class="r num">{inr(m.revenue)}</td><td class="r num">{inr(m.cost)}</td><td class="r num strong">{inr(m.margin)}<div class="faint small">{pct(m.marginBp)}</div></td></tr>
        {:else}<tr><td colspan="5" class="muted">{t("No stock items sold in this period.")}</td></tr>{/each}</tbody>
      </table></div>
      <h2>{t("Credit notes")}</h2>
      {#each v.creditNotes.filter((n) => n.date >= v.from && n.date <= v.to) as n (n.noteId)}
        <div class="item"><div class="row"><span><span class="strong">{n.number}</span> against {n.invoiceNumber} · {date(n.date)}</span><span class="num">{inr(n.total)}</span></div><p class="faint small">{n.reason}{n.irnStatus === "pending" ? " · IRN pending" : ""}</p></div>
      {:else}<p class="muted">{t("No credit notes in this period.")}</p>{/each}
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
  .mini { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin: 6px 0; }
  .warn { color: var(--clay); display: flex; gap: 6px; align-items: center; }
  .item { padding: 10px 0; border-bottom: 1px solid var(--line); }
  .item p { margin: 4px 0; }
  h3 { margin: 16px 0 6px; font-size: 1rem; }
  .tabs { display: flex; gap: 6px; flex-wrap: wrap; }
  .tabs button { background: none; border: 1px solid var(--line); border-radius: 999px; padding: 4px 12px; cursor: pointer; color: inherit; font: inherit; }
  .tabs button.on { border-color: var(--text); font-weight: 600; }
  .formgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 12px 14px; margin-top: 12px; }
  .formgrid .full { grid-column: 1 / -1; }
  tr.late td { color: var(--clay); }
  tr.sub td { border-top: none; padding-top: 0; }
  .ok { color: var(--sage); display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .error { color: var(--clay); display: flex; gap: 6px; align-items: center; }
  @media (max-width: 980px) { .grid { grid-template-columns: minmax(0, 1fr); } }
</style>
