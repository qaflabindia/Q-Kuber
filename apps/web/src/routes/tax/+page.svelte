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
  const COUNTS = ["deductees", "invoices", "b2b", "withoutPan"];
  const money = (k: string, v: string) => (/^-?\d+$/.test(v) && !COUNTS.includes(k) ? inr(v) : v);
  const pct = (bp: number | null) => (bp === null ? "—" : `${bp / 100}%`);
  const STATUS: Record<string, string> = { matched: "matched", amount_mismatch: "amount differs", missing_in_2b: "not in 2B", missing_in_books: "not in books", timing: "other period",
    duplicate: "duplicate", ineligible: "ineligible", not_available: "not available" };
  const openCases = $derived((data.view?.cases ?? []).filter((c) => c.status === "open"));
  const quarter = (m: string) => { const y = Number(m.slice(0, 4)), n = Number(m.slice(5, 7)); const fy = n >= 4 ? y : y - 1; return `${fy}-Q${n >= 4 ? Math.floor((n - 4) / 3) + 1 : 4}`; };
</script>

<svelte:head><title>{t("Tax · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{t("Tax")}</div>
  <h1>{t("GST and TDS")}</h1>
    <a href="/reports/writer">{t("Publish a statutory report")}</a>
  <p class="muted">{t("Rates and thresholds come only from reviewed rules with effective dates; with no rule in force nothing is computed and a case is raised. Input credit is reconciled to GSTR-2B invoice by invoice and bridged to the ledger. Returns are prepared from the books and are not filed until the portal's acknowledgement is recorded.")}</p>
</header>

<form method="GET" class="filters panel pad">
  <div class="field"><label for="f-period">{t("Month")}</label><input id="f-period" type="month" name="period" value={data.period} /></div>
  <button class="btn quiet">{t("Show")}</button>
</form>

{#if f?.message}<p class="error" role="alert"><Icon name="alert" size={15} /> {f.message}</p>{/if}
{#if f?.done}<p class="ok" role="status"><Icon name="check" size={15} /> {f.done}</p>{/if}
{#if f?.plan}<div class="plan"><PlanCard plan={f.plan} /></div>{/if}

{#if openCases.length}
  <section class="panel pad">
    <h2>{t("Open tax cases")}</h2>
    {#each openCases as c (c.caseId)}
      <div class="item">
        <div class="row"><strong>{c.kind.replaceAll("_", " ")}</strong><span class="faint small">raised by {c.raisedBy}</span></div>
        <p class="small">{c.detail}</p>
        <form method="POST" action="?/resolveCase" use:enhance={submit} class="mini"><input type="hidden" name="caseId" value={c.caseId} />
          <input name="resolution" required minlength="3" placeholder={t("How it was resolved")} aria-label={t("Resolution")} /><button class="btn quiet sm" disabled={busy}>{t("Close case")}</button></form>
      </div>
    {/each}
  </section>
{/if}

<section class="panel pad">
  <div class="row"><h2>Input credit against GSTR-2B, {data.period}</h2>
    {#if data.rec && !data.rec.imported}<span class="tag bad">{t("GSTR-2B not imported")}</span>{/if}</div>
  {#if !data.rec}<p class="error"><Icon name="alert" size={15} /> {t("The reconciliation could not be loaded.")}</p>
  {:else}
    <div class="stats">
      <div><span class="faint small">{t("In the books")}</span><strong class="num">{inr(data.rec.totals.books ?? "0")}</strong></div>
      <div><span class="faint small">{t("Claimable")}</span><strong class="num">{inr(data.rec.totals.claimable ?? "0")}</strong></div>
      <div><span class="faint small">{t("GST input in the ledger")}</span><strong class="num">{inr(data.rec.bridge.glMovement)}</strong></div>
      <div><span class="faint small">{t("Unexplained")}</span><strong class="num" class:bad={BigInt(data.rec.bridge.unexplained) !== 0n}>{inr(data.rec.bridge.unexplained)}</strong></div>
    </div>
    <p class="faint small">Ledger movement = invoices {inr(data.rec.bridge.invoices)} − reversed {inr(data.rec.bridge.reversed)} + re-availed {inr(data.rec.bridge.reclaimed)} − set off {inr(data.rec.bridge.utilised)}.</p>
    <div class="scroll"><table class="table">
      <thead><tr><th>{t("Date")}</th><th>{t("Supplier GSTIN")}</th><th>{t("Document")}</th><th class="r">{t("Books")}</th><th class="r">{t("GSTR-2B")}</th><th class="r">{t("Claimable")}</th><th>{t("Status")}</th><th>{t("Detail")}</th></tr></thead>
      <tbody>
        {#each data.rec.rows as r, i (i)}
          <tr><td>{date(r.date)}</td><td class="mono small">{r.supplierGstin ?? "—"}</td><td>{r.docNo ?? "—"}</td><td class="r num">{inr(r.bookTax)}</td>
            <td class="r num">{r.returnTax === null ? "" : inr(r.returnTax)}</td><td class="r num">{inr(r.claimable)}</td>
            <td><span class="tag" class:bad={r.status !== "matched"}>{STATUS[r.status] ?? r.status}</span></td><td class="small">{r.detail}</td></tr>
        {:else}<tr><td colspan="8" class="faint">{t("No input invoices or GSTR-2B lines this month.")}</td></tr>{/each}
      </tbody>
    </table></div>
  {/if}
  <div class="grid2">
    <form method="POST" action="?/import2b" use:enhance={submit} class="formgrid">
      <h3 class="full">{t("Import GSTR-2B")}</h3>
      <div class="field"><label for="g-period">{t("Month")}</label><input id="g-period" type="month" name="period" value={data.period} required /></div>
      <div class="field full"><label for="g-lines">{t("Lines: GSTIN, document, date, taxable ₹, tax ₹ (add \"not available\" if 2B says so)")}</label>
        <textarea id="g-lines" name="lines" rows="4" placeholder={t("29ABCDE1234F1Z5, INV-42, 2026-10-03, 10000, 1800")}></textarea></div>
      <div class="full"><button class="btn quiet" disabled={busy}>{t("Import")}</button></div>
    </form>
    <div>
      <form method="POST" action="?/eligibility" use:enhance={submit} class="formgrid">
        <h3 class="full">{t("Eligibility of a purchase")}</h3>
        <div class="field"><label for="e-j">{t("Purchase journal")}</label><input id="e-j" name="journalId" required /></div>
        <div class="field"><label for="e-el">{t("Credit")}</label><select id="e-el" name="eligible"><option value="no">{t("Ineligible (e.g. s.17(5))")}</option><option value="yes">{t("Eligible")}</option></select></div>
        <div class="field full"><label for="e-r">{t("Reason")}</label><input id="e-r" name="reason" required minlength="3" /></div>
        <div class="full"><button class="btn quiet" disabled={busy}>{t("Record")}</button></div>
      </form>
      <form method="POST" action="?/itc" use:enhance={submit} class="formgrid">
        <h3 class="full">{t("Reverse or re-avail credit")}</h3>
        <div class="field"><label for="i-j">{t("Purchase journal")}</label><input id="i-j" name="journalId" required /></div>
        <div class="field"><label for="i-k">{t("Why")}</label><select id="i-k" name="kind"><option value="unpaid_180">{t("Unpaid after 180 days (r.37)")}</option><option value="ineligible">{t("Ineligible")}</option><option value="reavail">{t("Re-avail: now paid")}</option></select></div>
        <div class="field"><label for="i-d">{t("Date")}</label><input id="i-d" type="date" name="date" value={data.today} /></div>
        <div class="field"><label for="i-a">{t("Amount (₹)")}</label><input id="i-a" name="amount" inputmode="decimal" placeholder={t("all that applies")} /></div>
        <div class="field full"><label for="i-r">{t("Reason")}</label><input id="i-r" name="reason" required minlength="3" /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{t("Prepare")}</button></div>
      </form>
    </div>
  </div>
</section>

<section class="panel pad">
  <h2>{t("TDS")}</h2>
  {#if data.tds}
    <div class="scroll"><table class="table">
      <thead><tr><th>{t("Month")}</th><th>{t("Section")}</th><th class="r">{t("Deducted")}</th><th class="r">{t("Deposited")}</th><th class="r">{t("Outstanding")}</th><th>{t("Due")}</th></tr></thead>
      <tbody>
        {#each data.tds.rows as r (r.period + r.section)}
          <tr class:late={r.late}><td>{r.period}</td><td>{r.section}</td><td class="r num">{inr(r.deducted)}</td><td class="r num">{inr(r.deposited)}</td>
            <td class="r num strong">{inr(r.outstanding)}</td><td>{date(r.dueDate)}{r.late ? " · late" : ""}</td></tr>
        {:else}<tr><td colspan="6" class="faint">{t("No TDS deducted yet.")}</td></tr>{/each}
      </tbody>
    </table></div>
    {#if data.tds.challans.length}<p class="faint small">Challans: {data.tds.challans.map((c) => `${c.bsr}/${c.challanNo} of ${c.depositedOn} for ${c.period}`).join(" · ")}</p>{/if}
  {:else}<p class="error"><Icon name="alert" size={15} /> {t("The TDS register could not be loaded.")}</p>{/if}
  <div class="grid2">
    <form method="POST" action="?/deduct" use:enhance={submit} class="formgrid">
      <h3 class="full">{t("Deduct TDS")}</h3>
      <div class="field"><label for="d-s">{t("Section")}</label><input id="d-s" name="section" required placeholder={t("194C")} /></div>
      <div class="field"><label for="d-ref">{t("Bill item or advance journal")}</label><input id="d-ref" name="ref" required placeholder={t("journal:account:party, or a journal")} /></div>
      <div class="field"><label for="d-c">{t("Lower-deduction certificate")}</label><input id="d-c" name="certNo" placeholder={t("optional")} /></div>
      <div class="field"><label for="d-cr">{t("Certificate rate %")}</label><input id="d-cr" name="certRate" inputmode="decimal" /></div>
      <div class="field"><label for="d-ct">{t("Valid to")}</label><input id="d-ct" type="date" name="certTo" /></div>
      <div class="full"><button class="btn primary" disabled={busy}>{t("Prepare deduction")}</button></div>
    </form>
    <form method="POST" action="?/deposit" use:enhance={submit} class="formgrid">
      <h3 class="full">{t("Deposit with challan")}</h3>
      <div class="field"><label for="p-m">{t("Month of deduction")}</label><input id="p-m" type="month" name="period" value={data.period} required /></div>
      <div class="field"><label for="p-s">{t("Section")}</label><input id="p-s" name="section" placeholder={t("all")} /></div>
      <div class="field"><label for="p-b">{t("From")}</label><select id="p-b" name="bankAccount">{#each data.banks as b (b.id)}<option value={b.id}>{b.name}</option>{/each}</select></div>
      <div class="field"><label for="p-d">{t("Deposited on")}</label><input id="p-d" type="date" name="depositedOn" value={data.today} required /></div>
      <div class="field"><label for="p-bsr">{t("BSR code")}</label><input id="p-bsr" name="bsr" required pattern={"\\d{7}"} /></div>
      <div class="field"><label for="p-cn">{t("Challan serial")}</label><input id="p-cn" name="challanNo" required pattern={"\\d{1,5}"} /></div>
      <div class="full"><button class="btn primary" disabled={busy}>{t("Prepare deposit")}</button></div>
    </form>
  </div>
</section>

<section class="panel pad">
  <h2>{t("Returns")}</h2>
  <form method="POST" action="?/prepareReturn" use:enhance={submit} class="mini">
    <select name="form" aria-label={t("Return")}><option>GSTR-3B</option><option>GSTR-1</option><option>26Q</option></select>
    <input name="period" value={data.period} aria-label={t("Period")} placeholder={t("YYYY-MM or YYYY-Q1")} />
    <button class="btn primary sm" disabled={busy}>{t("Prepare from the books")}</button>
    <span class="faint small">26Q is quarterly: {quarter(data.period)}</span>
  </form>
  {#each data.view?.returns ?? [] as r (r.returnId)}
    <div class="item">
      <div class="row"><strong>{r.form} {r.period} · version {r.latest.version}</strong><span class="tag" class:bad={!r.filed}>{r.filed ? `filed, ack ${r.filedVersion?.ackNo}` : r.status}</span></div>
      <div class="faint small">prepared by {r.latest.preparedBy}{r.latest.reviewedBy ? `, reviewed by ${r.latest.reviewedBy}` : ""}{r.latest.rejection ? ` · rejected: ${r.latest.rejection}` : ""}</div>
      <div class="totals small">{#each Object.entries(r.latest.totals) as [k, v] (k)}<span><span class="faint">{k}</span> {money(k, v)}{r.delta && BigInt(r.delta[k] ?? "0") ? ` (${BigInt(r.delta[k]!) > 0n ? "+" : ""}${inr(r.delta[k]!)})` : ""}</span>{/each}</div>
      <div class="acts">
        {#if r.status === "prepared"}
          <form method="POST" action="?/review" use:enhance={submit} class="mini"><input type="hidden" name="returnId" value={r.returnId} /><input type="hidden" name="decision" value="approved" /><button class="btn quiet sm" disabled={busy}>{t("Approve")}</button></form>
          <form method="POST" action="?/review" use:enhance={submit} class="mini"><input type="hidden" name="returnId" value={r.returnId} /><input type="hidden" name="decision" value="returned" />
            <input name="note" required minlength="3" placeholder={t("What to change")} aria-label={t("Note")} /><button class="btn quiet sm" disabled={busy}>{t("Return")}</button></form>
        {:else if r.status === "approved"}
          <form method="POST" action="?/submit" use:enhance={submit} class="mini"><input type="hidden" name="returnId" value={r.returnId} />
            <input name="channel" value="GST portal" aria-label={t("Channel")} /><button class="btn quiet sm" disabled={busy}>{t("Record submission")}</button></form>
        {:else if r.status === "submitted"}
          <form method="POST" action="?/acknowledge" use:enhance={submit} class="mini"><input type="hidden" name="returnId" value={r.returnId} />
            <input name="ackNo" required minlength="3" placeholder={t("Acknowledgement / ARN")} aria-label={t("Acknowledgement")} /><input type="date" name="ackDate" value={data.today} aria-label={t("Acknowledgement date")} />
            <button class="btn quiet sm" disabled={busy}>{t("Record acknowledgement")}</button></form>
          <form method="POST" action="?/reject" use:enhance={submit} class="mini"><input type="hidden" name="returnId" value={r.returnId} />
            <input name="reason" required minlength="3" placeholder={t("Portal's reason")} aria-label={t("Rejection reason")} /><button class="btn quiet sm" disabled={busy}>{t("Rejected")}</button></form>
        {/if}
      </div>
    </div>
  {:else}<p class="faint">{t("No returns prepared yet.")}</p>{/each}
</section>

<section class="panel pad">
  <div class="row"><h2>{t("Rule register")}</h2>
    <form method="POST" action="?/starters" use:enhance={submit}><button class="btn quiet sm" disabled={busy}>{t("Propose the starter rules")}</button></form></div>
  <div class="scroll"><table class="table">
    <thead><tr><th>{t("Kind")}</th><th>{t("Code")}</th><th>{t("Title")}</th><th class="r">{t("Rate")}</th><th class="r">{t("No PAN")}</th><th class="r">{t("Per item")}</th><th class="r">{t("Per year")}</th><th>{t("In force")}</th><th>{t("Source")}</th><th>{t("Status")}</th></tr></thead>
    <tbody>
      {#each data.rules ?? [] as r (r.ruleId + r.version)}
        <tr><td>{r.kind.toUpperCase()}</td><td>{r.code} v{r.version}</td><td>{r.title}</td><td class="r">{pct(r.rateBp)}</td><td class="r">{pct(r.rateNoPanBp)}</td>
          <td class="r num">{r.thresholdSingle ? inr(r.thresholdSingle) : ""}</td><td class="r num">{r.thresholdYear ? inr(r.thresholdYear) : ""}</td>
          <td>{date(r.effectiveFrom)}{r.effectiveTo ? ` to ${date(r.effectiveTo)}` : " onwards"}</td><td class="small">{r.source}</td>
          <td>{#if r.status === "approved"}<span class="tag">approved by {r.approvedBy}</span>{:else}
            <form method="POST" action="?/approveRule" use:enhance={submit} class="mini"><input type="hidden" name="ruleId" value={r.ruleId} /><input type="hidden" name="version" value={r.version} />
              <button class="btn quiet sm" disabled={busy || r.preparedBy === data.me} title={r.preparedBy === data.me ? "You entered this rule; another person reviews it" : "Checked against the source"}>{t("Approve")}</button></form>{/if}</td></tr>
      {:else}<tr><td colspan="10" class="faint">{t("No rules yet: nothing is computed until a rule is approved.")}</td></tr>{/each}
    </tbody>
  </table></div>
</section>

<style>
  .top { margin-bottom: 20px; }
  .top h1 { margin: 8px 0; }
  .top p { margin: 0; max-width: 72ch; }
  .pad { padding: 20px 22px; }
  .panel { margin-bottom: 16px; }
  .filters { display: flex; gap: 12px; align-items: end; flex-wrap: wrap; }
  .scroll { overflow-x: auto; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
  .r { text-align: right; }
  .grid2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 24px; align-items: start; margin-top: 16px; }
  .formgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 12px 14px; margin-bottom: 16px; }
  .formgrid .full { grid-column: 1 / -1; }
  .mini { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
  .acts { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 8px; }
  .item { padding: 10px 0; border-bottom: 1px solid var(--line); }
  .item p { margin: 4px 0; }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 12px; margin: 8px 0; }
  .stats div { display: grid; gap: 2px; }
  .totals { display: flex; gap: 6px 16px; flex-wrap: wrap; margin-top: 6px; }
  .tag { font-size: 12px; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--line); color: var(--text-2); white-space: nowrap; }
  .tag.bad, .bad { color: var(--clay); border-color: var(--clay); }
  tr.late td:last-child { color: var(--clay); }
  h3 { font-size: 15px; font-family: var(--sans); font-weight: 600; margin: 4px 0 0; }
  textarea { width: 100%; font: inherit; }
  .ok { color: var(--sage); display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .error { color: var(--clay); display: flex; gap: 6px; align-items: center; }
  .plan { margin-bottom: 16px; }
  @media (max-width: 980px) { .grid2 { grid-template-columns: minmax(0, 1fr); } }
</style>
