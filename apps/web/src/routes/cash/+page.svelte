<script lang="ts">
  import { forBook, inr } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const t = useT();
  import { enhance } from "$app/forms";
  import Icon from "$lib/components/Icon.svelte";
  import { date } from "$lib/format";

  let { data, form } = $props();
  const f = $derived(form as { done?: string; message?: string } | null);
  let busy = $state(false);
  const submit = () => { busy = true; return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => { busy = false; await update({ reset: false }); }; };
  const p = $derived(data.position), fc = $derived(data.forecast);
  const nz = (x: string | null) => (x && BigInt(x) ? inr(x) : "");
  const open = $derived((fc?.items ?? []).filter((i) => !i.removed && !i.realised));
  const SRC: Record<string, string> = { receivable: "Invoice", payable: "Bill", tds: "TDS", manual: "Assumption", transit: "In transit" };
  let week = $state<number | null>(null);
</script>

<svelte:head><title>{t("Cash · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{t("Cash")}</div>
  <h1>{t("Cash position and forecast")}</h1>
  <p class="muted">{t("What the bank holds, how fresh that is, and what of it is free: uncleared payments, restricted cash and approved payment batches come off; money not yet in the bank is never counted. The forecast runs week by week from there.")}</p>
</header>

<form method="GET" class="filters panel pad">
  <div class="field"><label for="f-asof">{t("As of")}</label><input id="f-asof" type="date" name="asOf" value={data.asOf} /></div>
  <button class="btn quiet">{t("Show")}</button>
</form>

{#if f?.message}<p class="error" role="alert"><Icon name="alert" size={15} /> {f.message}</p>{/if}
{#if f?.done}<p class="ok" role="status"><Icon name="check" size={15} /> {f.done}</p>{/if}

{#if !p}
  <div class="panel pad"><p class="error"><Icon name="alert" size={15} /> {t("The cash position could not be loaded.")}</p></div>
{:else}
  <section class="panel pad">
    <div class="stats">
      <div><span class="faint small">{t("Usable cash")}</span><strong class="num big">{inr(p.totals.usableCash)}</strong></div>
      <div><span class="faint small">{t("Undrawn committed facilities")}</span><strong class="num">{inr(p.totals.undrawnFacilities)}</strong></div>
      <div><span class="faint small">{t("Usable liquidity")}</span><strong class="num">{inr(p.totals.usableLiquidity)}</strong></div>
      <div><span class="faint small">{t("Cash in the ledger")}</span><strong class="num">{inr(p.totals.ledger)}</strong></div>
    </div>
    {#if p.stale.length || p.unknown.length}<p class="error small"><Icon name="alert" size={14} /> {p.unknown.length ? `No bank evidence for ${p.unknown.join(", ")}: not counted. ` : ""}{p.stale.length ? `Stale bank balance: ${p.stale.join(", ")}. Payments from these are limited to the last statement.` : ""}</p>{/if}
    <div class="scroll"><table class="table">
      <thead><tr><th>{t("Account")}</th><th class="r">{t("Ledger")}</th><th class="r">{t("Bank")}</th><th>{t("Bank as of")}</th><th class="r">{t("Uncleared payments")}</th><th class="r">{t("In transit")}</th><th class="r">{t("Restricted")}</th><th class="r">{t("Approved batches")}</th><th class="r">{t("Usable")}</th></tr></thead>
      <tbody>
        {#each p.accounts as a (a.glAccountId)}
          <tr class:late={a.stale}><td>{a.name}{#each a.problems as pr}<div class="faint small">{pr}</div>{/each}</td><td class="r num">{inr(a.ledger)}</td>
            <td class="r num">{a.bankAccountId ? (a.bankBalance ? inr(a.bankBalance) : "—") : "no bank"}</td>
            <td>{a.bankAsOf ? `${date(a.bankAsOf)}${a.ageDays ? ` · ${a.ageDays}d` : ""}` : ""}{#if a.stale}<span class="tag bad">{t("stale")}</span>{/if}</td>
            <td class="r num">{nz(a.outstandingPayments)}</td><td class="r num">{nz(a.depositsInTransit)}{BigInt(a.internalTransfersInTransit) ? " ⇄" : ""}</td>
            <td class="r num">{nz(a.restricted)}</td><td class="r num">{nz(a.approvedOutflows)}</td><td class="r num strong">{a.usable === null ? "unknown" : inr(a.usable)}</td></tr>
        {/each}
      </tbody>
      <tfoot><tr><th>{t("Total")}</th><th class="r num">{inr(p.totals.ledger)}</th><th class="r num">{inr(p.totals.bank)}</th><th></th><th class="r num">{inr(p.totals.outstandingPayments)}</th>
        <th class="r num">{inr(p.totals.depositsInTransit)}</th><th class="r num">{inr(p.totals.restricted)}</th><th class="r num">{inr(p.totals.approvedOutflows)}</th><th class="r num">{inr(p.totals.usableCash)}</th></tr></tfoot>
    </table></div>
    <p class="faint small">{t("⇄ includes transfers between your own accounts: counted once the receiving bank shows them.")}</p>
  </section>
{/if}

{#if fc}
  <section class="panel pad">
    <div class="row"><h2>{fc.weeks.length}-week forecast</h2>
      {#if fc.shortfall}<span class="tag bad">short in week {fc.shortfall.week} ({date(fc.shortfall.from)}) by {inr(fc.shortfall.gap)}</span>{:else}<span class="tag">no week below {inr(fc.minimumCash)}</span>{/if}</div>
    <p class="faint small">Lowest: week {fc.lowest.week} from {date(fc.lowest.from)}, {inr(fc.lowest.closing)}. Opening is today's usable cash; open invoices and bills come from the ledger, so a settled one drops out.</p>
    <div class="scroll"><table class="table">
      <thead><tr><th>{t("Week")}</th><th class="r">{t("Opening")}</th><th class="r">{t("Receipts")}</th><th class="r">{t("Disbursements")}</th><th class="r">{t("Closing")}</th></tr></thead>
      <tbody>
        {#each fc.weeks as w (w.week)}
          <tr class:late={w.belowMinimum}><td><button type="button" class="link" onclick={() => (week = week === w.week ? null : w.week)}>{w.week} · {date(w.from)}</button></td>
            <td class="r num">{inr(w.opening)}</td><td class="r num">{nz(w.receipts)}</td><td class="r num">{nz(w.disbursements)}</td><td class="r num strong">{inr(w.closing)}</td></tr>
          {#if week === w.week}
            {#each fc.lines.filter((l) => l.week === w.week) as l, i (i)}
              <tr class="drawer"><td class="small">{SRC[l.source] ?? l.source}: {l.description}</td><td class="small">{date(l.date)}</td>
                <td class="r num small">{l.direction === "in" ? inr(l.expected) : ""}</td><td class="r num small">{l.direction === "out" ? inr(l.expected) : ""}</td>
                <td class="small faint">{l.probabilityBp / 100}% · {l.owner} · {l.confidence}{l.assumption ? ` · ${l.assumption}` : ""}</td></tr>
            {:else}<tr class="drawer"><td colspan="5" class="faint small">{t("Nothing expected this week.")}</td></tr>{/each}
          {/if}
        {/each}
      </tbody>
    </table></div>
    {#if fc.settledOverrides.length}<p class="faint small">Settled since they were moved (now actuals): {fc.settledOverrides.map((o) => o.description).join("; ")}.</p>{/if}
    {#if fc.pastManualItems.length}<p class="error small"><Icon name="alert" size={14} /> Past assumptions not yet matched to an actual: {fc.pastManualItems.map((o) => `${o.description} (${o.date})`).join("; ")}.</p>{/if}
  </section>

  {#if data.recurring?.length}
    <section class="panel pad" aria-labelledby="recurring-h">
      <h2 id="recurring-h">{t("Recurring payments seen in your messages")}</h2>
      <p class="faint small">{t("Each pattern rests only on payment messages you shared that a bank statement has since confirmed: same payee, same amount, a steady day. Accepting adds it to the forecast as projected cash; nothing is posted, and each payment still needs its statement line.")}</p>
      {#each data.recurring as rp (rp.proposalId)}
        <div class="item">
          <div class="row"><strong>{rp.description}</strong><span class="tag">{rp.confidence} confidence</span></div>
          <p class="faint small">{rp.direction === "in" ? "Into" : "From"} {rp.cashAccount} · against {rp.counterAccount} · seen {rp.occurrences}× from {date(rp.firstDate)} to {date(rp.lastDate)} · next {date(rp.nextDate)}</p>
          <details><summary class="small">Evidence ({rp.evidence.length} confirmed entries)</summary>
            <ul class="small">{#each rp.evidence as e (e.journalId)}<li>{date(e.txnDate)} · {e.channel === "sms" ? "SMS" : e.channel} · <span class="faint">{e.journalId}</span></li>{/each}</ul>
          </details>
          <div class="acts">
            <form method="POST" action="?/acceptProposal" use:enhance={submit} class="mini">
              <input type="hidden" name="proposalId" value={rp.proposalId} />
              <input name="owner" placeholder={rp.direction === "in" ? "Collections" : "Payables"} aria-label={t("Owner")} minlength="2" />
              <input type="date" name="until" aria-label={t("Until (optional)")} />
              <button class="btn primary sm" disabled={busy}>{t("Add to forecast")}</button>
            </form>
            <form method="POST" action="?/dismissProposal" use:enhance={submit} class="mini">
              <input type="hidden" name="proposalId" value={rp.proposalId} />
              <input name="reason" required minlength="3" placeholder={t("Why not recurring")} aria-label={t("Reason")} />
              <button class="btn quiet sm" disabled={busy}>{t("Dismiss")}</button>
            </form>
          </div>
        </div>
      {/each}
    </section>
  {/if}

  <div class="grid">
    <section class="panel pad">
      <h2>{t("Assumptions")}</h2>
      {#each open as it (it.itemId)}
        <div class="item">
          <div class="row"><strong>{it.description}</strong><span class="faint small">{it.kind === "override" ? "moves an open item" : `${it.direction === "in" ? "receipt" : "payment"} ${it.amount ? inr(it.amount) : ""}`} · {date(it.date)}{it.recurrence !== "none" ? ` · ${it.recurrence}` : ""} · {it.probabilityBp / 100}% · {it.owner}</span></div>
          <div class="acts">
            {#if it.kind === "manual" && it.recurrence === "none"}
              <form method="POST" action="?/realise" use:enhance={submit} class="mini"><input type="hidden" name="itemId" value={it.itemId} /><input name="journalId" required placeholder={t("Actual journal")} aria-label={t("Actual journal")} /><button class="btn quiet sm" disabled={busy}>{t("It happened")}</button></form>
            {/if}
            <form method="POST" action="?/remove" use:enhance={submit} class="mini"><input type="hidden" name="itemId" value={it.itemId} /><input name="reason" required minlength="3" placeholder={t("Why")} aria-label={t("Reason")} /><button class="btn quiet sm" disabled={busy}>{t("Remove")}</button></form>
          </div>
        </div>
      {:else}<p class="faint">{t("None: the forecast is the open items as they stand.")}</p>{/each}
      <form method="POST" action="?/item" use:enhance={submit} class="formgrid">
        <h3 class="full">{t("Add an assumption")}</h3>
        <div class="field"><label for="i-k">{t("Kind")}</label><select id="i-k" name="kind"><option value="manual">{t("Receipt or payment")}</option><option value="override">{t("Move an open item")}</option></select></div>
        <div class="field"><label for="i-ref">{t("Open item (to move)")}</label><select id="i-ref" name="ref"><option value="">—</option>{#each fc.lines.filter((l) => l.source === "receivable" || l.source === "payable") as l (l.ref)}<option value={l.ref}>{l.description}</option>{/each}</select></div>
        <div class="field"><label for="i-dir">{t("Direction")}</label><select id="i-dir" name="direction"><option value="out">{t("Payment")}</option><option value="in">{t("Receipt")}</option></select></div>
        <div class="field"><label for="i-amt">{forBook(t("Amount (₹)"))}</label><input id="i-amt" name="amount" inputmode="decimal" /></div>
        <div class="field"><label for="i-date">{t("Expected on")}</label><input id="i-date" type="date" name="date" value={data.asOf} required /></div>
        <div class="field"><label for="i-p">{t("Probability %")}</label><input id="i-p" name="probability" inputmode="decimal" value="100" /></div>
        <div class="field"><label for="i-own">{t("Owner")}</label><input id="i-own" name="owner" required minlength="2" /></div>
        <div class="field"><label for="i-c">{t("Confidence")}</label><select id="i-c" name="confidence"><option>medium</option><option>high</option><option>low</option></select></div>
        <div class="field"><label for="i-r">{t("Repeats")}</label><select id="i-r" name="recurrence"><option value="none">{t("Once")}</option><option value="weekly">{t("Weekly")}</option><option value="monthly">{t("Monthly")}</option></select></div>
        <div class="field"><label for="i-u">{t("Until")}</label><input id="i-u" type="date" name="until" /></div>
        <div class="field full"><label for="i-d">{t("What and why")}</label><input id="i-d" name="description" required minlength="3" /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{t("Add assumption")}</button></div>
      </form>
    </section>

    <section class="panel pad">
      <h2>{t("Restricted cash")}</h2>
      {#each p?.restrictions ?? [] as r (r.restrictionId)}
        <div class="item"><div class="row"><strong>{inr(r.amount)} in {r.glAccountId}</strong><span class="faint small">from {date(r.from)}{r.until ? ` to ${date(r.until)}` : ""}</span></div><p class="small">{r.reason}</p>
          <form method="POST" action="?/release" use:enhance={submit} class="mini"><input type="hidden" name="restrictionId" value={r.restrictionId} /><input type="date" name="on" value={data.asOf} aria-label={t("Released on")} />
            <input name="reason" required minlength="3" placeholder={t("Why released")} aria-label={t("Reason")} /><button class="btn quiet sm" disabled={busy}>{t("Release")}</button></form></div>
      {:else}<p class="faint">{t("None.")}</p>{/each}
      <form method="POST" action="?/restrict" use:enhance={submit} class="formgrid">
        <div class="field"><label for="r-a">{t("Account")}</label><select id="r-a" name="glAccountId">{#each data.cashAccounts as c (c.id)}<option value={c.id}>{c.name}</option>{/each}</select></div>
        <div class="field"><label for="r-amt">{forBook(t("Amount (₹)"))}</label><input id="r-amt" name="amount" required inputmode="decimal" /></div>
        <div class="field"><label for="r-f">{t("From")}</label><input id="r-f" type="date" name="from" value={data.asOf} required /></div>
        <div class="field"><label for="r-u">{t("Until")}</label><input id="r-u" type="date" name="until" /></div>
        <div class="field full"><label for="r-why">{t("Reason (lien, margin money, escrow…)")}</label><input id="r-why" name="reason" required minlength="3" /></div>
        <div class="full"><button class="btn quiet" disabled={busy}>{t("Restrict")}</button></div>
      </form>

      <h2 class="gap">{t("Facilities")}</h2>
      {#each p?.facilities ?? [] as fa (fa.facilityId)}
        <div class="item row"><strong>{fa.lender}</strong><span class="faint small">limit {inr(fa.limit)} · drawn {inr(fa.drawn)} · undrawn {inr(fa.undrawn)}{fa.counts ? "" : " · not counted (uncommitted or expired)"}</span></div>
      {:else}<p class="faint">{t("None.")}</p>{/each}
      <form method="POST" action="?/facility" use:enhance={submit} class="formgrid">
        <div class="field"><label for="fa-l">{t("Lender")}</label><input id="fa-l" name="lender" required minlength="2" /></div>
        <div class="field"><label for="fa-lim">{forBook(t("Limit (₹)"))}</label><input id="fa-lim" name="limit" required inputmode="decimal" /></div>
        <div class="field"><label for="fa-acc">{t("Loan account")}</label><select id="fa-acc" name="loanAccountId">{#each data.loanAccounts as c (c.id)}<option value={c.id}>{c.name}</option>{/each}</select></div>
        <div class="field"><label for="fa-c">{t("Committed")}</label><select id="fa-c" name="committed"><option value="yes">{t("Yes")}</option><option value="no">{t("No")}</option></select></div>
        <div class="field"><label for="fa-e">{t("Expires")}</label><input id="fa-e" type="date" name="expiresOn" /></div>
        <div class="full"><button class="btn quiet" disabled={busy}>{t("Save facility")}</button></div>
      </form>

      <h2 class="gap">{t("Policy")}</h2>
      <form method="POST" action="?/policy" use:enhance={submit} class="formgrid">
        <div class="field"><label for="po-m">{forBook(t("Minimum cash (₹)"))}</label><input id="po-m" name="minimumCash" inputmode="decimal" value={fc ? (Number(BigInt(fc.minimumCash)) / 100).toString() : "0"} /></div>
        <div class="field"><label for="po-w">{t("Weeks")}</label><input id="po-w" name="horizonWeeks" inputmode="numeric" value={fc?.weeks.length ?? 13} /></div>
        <div class="full"><button class="btn quiet" disabled={busy}>{t("Save")}</button></div>
      </form>
    </section>
  </div>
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
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 12px; margin-bottom: 12px; }
  .stats div { display: grid; gap: 2px; }
  .big { font-size: 1.4em; }
  .acts { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 6px; }
  .mini { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
  .item { padding: 10px 0; border-bottom: 1px solid var(--line); }
  .item p { margin: 4px 0; }
  .formgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 12px 14px; margin-top: 12px; }
  .formgrid .full { grid-column: 1 / -1; }
  .tag { font-size: 12px; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--line); color: var(--text-2); white-space: nowrap; margin-left: 6px; }
  .tag.bad, .bad { color: var(--clay); border-color: var(--clay); }
  tr.late td { color: var(--clay); }
  tr.drawer td { background: var(--paper-2, transparent); }
  .link { background: none; border: 0; padding: 0; color: inherit; text-decoration: underline; cursor: pointer; font: inherit; }
  h3 { font-size: 15px; font-family: var(--sans); font-weight: 600; margin: 4px 0 0; }
  .gap { margin-top: 20px; }
  .ok { color: var(--sage); display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .error { color: var(--clay); display: flex; gap: 6px; align-items: center; }
  @media (max-width: 980px) { .grid { grid-template-columns: minmax(0, 1fr); } }
</style>
