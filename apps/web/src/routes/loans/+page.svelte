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
  const loans = $derived(v?.loans ?? []);
  const open = $derived(loans.filter((l) => !l.closedOn));
  let pick = $state("");
  const shown = $derived(loans.find((l) => l.loanId === pick) ?? loans[0]);
  const lender = (id: string) => loans.find((l) => l.loanId === id)?.lender ?? id;
  const covenant = (loanId: string, id: string) => loans.find((l) => l.loanId === loanId)?.covenants.find((c) => c.covenantId === id)?.name ?? id;
  const KIND: Record<string, string> = { term_loan: "Term loan", working_capital: "Working capital" };
  const METHOD: Record<string, string> = { emi: "Equal instalments (EMI)", equal_principal: "Equal principal", bullet: "Bullet" };
  let tab = $state<"draw" | "repay" | "accrue" | "fee" | "reclass" | "test" | "loan" | "covenant" | "rate">("draw");
  const TABS = [["draw", "Drawdown"], ["repay", "Repayment"], ["accrue", "Accrue interest"], ["fee", "Upfront fee"], ["reclass", "Current maturities"], ["test", "Test covenants"],
    ["loan", "Set up a loan"], ["covenant", "Add covenant"], ["rate", "Rate reset"]] as const;
  let metric = $state("dscr");
</script>

<svelte:head><title>{tx("Borrowings · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div class="eyebrow">{tx("Cash & close")}</div>
  <h1>{tx("Borrowings")}</h1>
  <p class="muted">{tx("Each loan from its lender contract: drawdowns, repayments and the principal outstanding from the ledger, interest accrued day by day at the rate in force, the part due within twelve months, and every covenant tested on its contractual definition. A breach opens an action for its owner.")}</p>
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
  <div class="panel pad"><p class="error"><Icon name="alert" size={15} /> {tx("Borrowings could not be loaded.")}</p></div>
{:else}
  <section class="panel pad">
    <h2>Roll-forward, {date(v.from)} to {date(v.to)}</h2>
    <div class="scroll"><table class="table">
      <thead><tr><th>{tx("Lender")}</th><th>{tx("Rate")}</th><th class="r">{tx("Opening")}</th><th class="r">{tx("Drawn")}</th><th class="r">{tx("Repaid")}</th><th class="r">{tx("Closing")}</th><th class="r">{tx("Due in 12 months")}</th><th class="r">{tx("Interest accrued")}</th><th class="r">{tx("Interest paid")}</th><th class="r">{tx("Interest owed")}</th></tr></thead>
      <tbody>
        {#each loans as l (l.loanId)}
          {@const r = l.rollForward}
          <tr class:late={!r.ties}><td>{l.lender}<div class="faint small">{KIND[l.kind] ?? l.kind}{l.reference ? ` · ${l.reference}` : ""}{l.closedOn ? ` · closed ${date(l.closedOn)}` : ""}</div></td>
            <td class="small">{l.rateNow}%{l.rate.type === "floating" ? " floating" : ""}</td>
            <td class="r num">{inr(r.opening)}</td><td class="r num">{inr(r.drawdowns)}</td><td class="r num">{inr(r.repayments)}</td><td class="r num strong">{inr(r.closing)}</td>
            <td class="r num">{inr(l.dueWithinYear)}</td><td class="r num">{inr(r.interestAccrued)}</td><td class="r num">{inr(r.interestPaid)}</td><td class="r num">{inr(r.interestOutstanding)}</td></tr>
        {:else}<tr><td colspan="10" class="muted">{tx("No loans set up yet.")}</td></tr>{/each}
      </tbody>
      {#if loans.length}<tfoot><tr><th colspan="2">{tx("All borrowings")}</th><th class="r num">{inr(v.totals.opening)}</th><th class="r num">{inr(v.totals.drawdowns)}</th><th class="r num">{inr(v.totals.repayments)}</th>
        <th class="r num">{inr(v.totals.closing)}</th><th></th><th class="r num">{inr(v.totals.interestAccrued)}</th><th class="r num">{inr(v.totals.interestPaid)}</th><th></th></tr></tfoot>{/if}
    </table></div>
    <p class="faint small">Opening plus drawdowns less repayments equals closing for every loan{loans.some((l) => !l.rollForward.ties) ? "; rows in red do not, because principal was posted outside these operations" : ""}. On the balance sheet: {inr(v.totals.nonCurrent)} non-current, {inr(v.totals.current)} current maturities.</p>
  </section>

  {#if v.actions.length}
    <section class="panel pad">
      <h2>{tx("Covenant actions")}</h2>
      {#each v.actions as a (a.actionId)}
        <div class="item"><div class="row"><span class:late={a.overdue}><strong>{lender(a.loanId)}</strong>: {covenant(a.loanId, a.covenantId)}, tested {date(a.testDate)}</span>
          <span class="small">{a.status === "open" ? `Open · ${a.owner} · due ${date(a.due)}${a.overdue ? " · overdue" : ""}` : a.status === "cured" ? "Cured" : "Waived"}</span></div>
          <p class="faint small">{a.note}</p>
          {#if a.status === "open"}<form method="POST" action="?/resolve" use:enhance={submit} class="mini"><input type="hidden" name="actionId" value={a.actionId} />
            <select name="status" aria-label={tx("Outcome")}><option value="cured">{tx("Cured")}</option><option value="waived">{tx("Waived by the lender")}</option></select>
            <input name="note" required minlength="3" placeholder={tx("evidence: lender's letter, compliance certificate")} aria-label={tx("Note")} /><button class="btn quiet sm" disabled={busy}>{tx("Close")}</button></form>{/if}</div>
      {/each}
    </section>
  {/if}

  <section class="panel pad">
    <div class="tabs" role="tablist">{#each TABS as [k, l] (k)}<button type="button" role="tab" aria-selected={tab === k} class:on={tab === k} onclick={() => (tab = k)}>{l}</button>{/each}</div>
    {#snippet loanPick(all = false)}
      <div class="field"><label for="x-loan-{tab}">{tx("Loan")}</label><select id="x-loan-{tab}" name="loanId">{#if all}<option value="">{tx("Every open loan")}</option>{/if}{#each open as l (l.loanId)}<option value={l.loanId}>{l.lender}{l.reference ? ` · ${l.reference}` : ""}</option>{/each}</select></div>
    {/snippet}
    {#if tab === "draw"}
      <form method="POST" action="?/draw" use:enhance={submit} class="formgrid">
        {@render loanPick()}
        <div class="field"><label for="d-amt">{forBook(tx("Amount (₹)"))}</label><input id="d-amt" name="amount" required inputmode="decimal" /></div>
        <div class="field"><label for="d-date">{tx("Date")}</label><input id="d-date" type="date" name="date" value={data.today} /></div>
        <div class="field"><label for="d-bank">{tx("Into bank account")}</label><input id="d-bank" name="bank" required placeholder={tx("account code")} /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Prepare drawdown")}</button> <span class="faint small">{tx("Never beyond the sanctioned limit. Approved by someone other than the preparer.")}</span></div>
      </form>
    {:else if tab === "repay"}
      <form method="POST" action="?/repay" use:enhance={submit} class="formgrid">
        {@render loanPick()}
        <div class="field"><label for="p-date">{tx("Date")}</label><input id="p-date" type="date" name="date" value={data.today} /></div>
        <div class="field"><label for="p-pr">{forBook(tx("Principal (₹)"))}</label><input id="p-pr" name="principal" inputmode="decimal" placeholder={tx("the instalment due")} /></div>
        <div class="field"><label for="p-int">{forBook(tx("Interest (₹)"))}</label><input id="p-int" name="interest" inputmode="decimal" placeholder={tx("the interest accrued")} /></div>
        <div class="field"><label for="p-bank">{tx("From bank account")}</label><input id="p-bank" name="bank" required placeholder={tx("account code")} /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Prepare repayment")}</button> <span class="faint small">{tx("Principal and interest are kept apart; interest above the accrual is a finance cost of the day.")}</span></div>
      </form>
    {:else if tab === "accrue"}
      <form method="POST" action="?/accrue" use:enhance={submit} class="formgrid">
        {@render loanPick(true)}
        <div class="field"><label for="a-thr">{tx("Through")}</label><input id="a-thr" type="date" name="through" value={data.to} /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Prepare accrual")}</button> <span class="faint small">{tx("Each day's principal at the rate in force that day; upfront fees are amortised at the same time.")}</span></div>
      </form>
    {:else if tab === "fee"}
      <form method="POST" action="?/fee" use:enhance={submit} class="formgrid">
        {@render loanPick()}
        <div class="field"><label for="e-amt">{forBook(tx("Amount (₹)"))}</label><input id="e-amt" name="amount" required inputmode="decimal" /></div>
        <div class="field"><label for="e-desc">{tx("Fee")}</label><input id="e-desc" name="description" value="processing fee" /></div>
        <div class="field"><label for="e-date">{tx("Date")}</label><input id="e-date" type="date" name="date" value={data.today} /></div>
        <div class="field"><label for="e-bank">{tx("From bank account")}</label><input id="e-bank" name="bank" required placeholder={tx("account code")} /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Prepare fee")}</button> <span class="faint small">{tx("Held against the borrowing and spread over the loan's life.")}</span></div>
      </form>
    {:else if tab === "reclass"}
      <form method="POST" action="?/reclass" use:enhance={submit} class="formgrid">
        <div class="field"><label for="c-asof">{tx("Balance sheet date")}</label><input id="c-asof" type="date" name="asOf" value={data.to} /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Prepare reclassification")}</button> <span class="faint small">{tx("Moves principal due within twelve months, by each schedule, to current maturities.")}</span></div>
      </form>
    {:else if tab === "test"}
      <form method="POST" action="?/test" use:enhance={submit} class="formgrid">
        {@render loanPick(true)}
        <div class="field"><label for="t-asof">{tx("Test dates up to")}</label><input id="t-asof" type="date" name="asOf" value={data.to} /></div>
        <div class="full"><button class="btn primary" disabled={busy}>{tx("Prepare covenant tests")}</button> <span class="faint small">{loans.reduce((t, l) => t + l.testsDue.length, 0)} test(s) due and not yet done.</span></div>
      </form>
    {:else if tab === "rate"}
      <form method="POST" action="?/rate" use:enhance={submit} class="formgrid">
        {@render loanPick()}
        <div class="field"><label for="r-from">{tx("From")}</label><input id="r-from" type="date" name="from" required value={data.today} /></div>
        <div class="field"><label for="r-pct">{tx("New rate (% a year)")}</label><input id="r-pct" name="annual" required inputmode="decimal" /></div>
        <div class="field full"><label for="r-why">{tx("Lender's notice")}</label><input id="r-why" name="reason" required minlength="3" placeholder={tx("MCLR reset letter dated …")} /></div>
        <div class="full"><button class="btn quiet" disabled={busy}>{tx("Record reset")}</button> <span class="faint small">{tx("Takes effect after the last accrual.")}</span></div>
      </form>
    {:else}
      <form method="POST" action={tab === "loan" ? "?/loan" : "?/covenant"} use:enhance={submit} class="formgrid">
        {#if tab === "loan"}
          <div class="field"><label for="n-lender">{tx("Lender")}</label><input id="n-lender" name="lender" required minlength="2" /></div>
          <div class="field"><label for="n-ref">{tx("Reference")}</label><input id="n-ref" name="reference" placeholder={tx("sanction letter number")} /></div>
          <div class="field"><label for="n-kind">{tx("Kind")}</label><select id="n-kind" name="kind"><option value="term_loan">{tx("Term loan")}</option><option value="working_capital">{tx("Working capital")}</option></select></div>
          <div class="field"><label for="n-limit">{forBook(tx("Sanctioned limit (₹)"))}</label><input id="n-limit" name="limit" required inputmode="decimal" /></div>
          <div class="field"><label for="n-sanc">{tx("Sanctioned on")}</label><input id="n-sanc" type="date" name="sanctionDate" required value={data.today} /></div>
          <div class="field"><label for="n-mat">{tx("Matures on")}</label><input id="n-mat" type="date" name="maturityDate" required /></div>
          <div class="field"><label for="n-rtype">{tx("Rate")}</label><select id="n-rtype" name="rateType"><option value="fixed">{tx("Fixed")}</option><option value="floating">{tx("Floating")}</option></select></div>
          <div class="field"><label for="n-pct">{tx("Rate (% a year)")}</label><input id="n-pct" name="annual" required inputmode="decimal" /></div>
          <div class="field"><label for="n-bench">{tx("Benchmark")}</label><input id="n-bench" name="benchmark" placeholder={tx("e.g. 1-year MCLR")} /></div>
          <div class="field"><label for="n-spread">{tx("Spread (%)")}</label><input id="n-spread" name="spread" inputmode="decimal" /></div>
          <div class="field"><label for="n-dc">{tx("Day count")}</label><select id="n-dc" name="dayCount"><option>ACT/365</option><option>ACT/360</option></select></div>
          <div class="field"><label for="n-meth">{tx("Repayment")}</label><select id="n-meth" name="method">{#each Object.entries(METHOD) as [k, l] (k)}<option value={k}>{l}</option>{/each}</select></div>
          <div class="field"><label for="n-n">{tx("Instalments")}</label><input id="n-n" name="instalments" required inputmode="numeric" value="1" /></div>
          <div class="field"><label for="n-every">{tx("Every (months)")}</label><input id="n-every" name="everyMonths" inputmode="numeric" value="1" /></div>
          <div class="field"><label for="n-first">{tx("First instalment")}</label><input id="n-first" type="date" name="firstDue" required /></div>
          <div class="field full"><label for="n-sec">{tx("Security")}</label><input id="n-sec" name="security" placeholder={tx("hypothecation of stock and book debts; equitable mortgage of …")} /></div>
          <h3 class="full">{tx("Covenant (optional)")}</h3>
        {:else}
          {@render loanPick()}
        {/if}
        <div class="field"><label for="v-name">{tx("Covenant")}</label><input id="v-name" name="cName" required={tab === "covenant"} placeholder={tx("Minimum DSCR")} /></div>
        <div class="field"><label for="v-metric">{tx("Measured by")}</label><select id="v-metric" name="cMetric" bind:value={metric}>{#each Object.keys(v.metrics) as k (k)}<option value={k}>{k.replace("_", " ")}</option>{/each}<option value="kpi">{tx("A certified metric")}</option></select></div>
        {#if metric === "kpi"}<div class="field"><label for="v-kpi">{tx("Metric id")}</label><input id="v-kpi" name="cKpi" required /></div>{/if}
        <div class="field"><label for="v-cmp">{tx("Must be")}</label><select id="v-cmp" name="cComparator"><option value="gte">{tx("At least")}</option><option value="lte">{tx("At most")}</option></select></div>
        <div class="field"><label for="v-th">{tx("Threshold")}</label><input id="v-th" name="cThreshold" inputmode="decimal" placeholder="1.25" /></div>
        <div class="field"><label for="v-every">{tx("Tested every (months)")}</label><input id="v-every" name="cEvery" inputmode="numeric" value="3" /></div>
        <div class="field"><label for="v-first">{tx("First test")}</label><input id="v-first" type="date" name="cFirst" /></div>
        <div class="field"><label for="v-cure">{tx("Cure period (days)")}</label><input id="v-cure" name="cCure" inputmode="numeric" value="30" /></div>
        <div class="field"><label for="v-owner">{tx("Owner")}</label><input id="v-owner" name="cOwner" placeholder={tx("controller:asha")} /></div>
        <div class="field full"><label for="v-def">{tx("Contract definition")}</label><input id="v-def" name="cDefinition" placeholder={tx("as defined in clause … of the facility agreement")} /></div>
        <p class="faint small full">{v.metrics[metric] ?? "A metric certified in the CFO cockpit, for the twelve months to the test date."}</p>
        <div class="full"><button class="btn quiet" disabled={busy}>{tab === "loan" ? "Save loan" : "Add covenant"}</button>{#if tab === "loan"} <span class="faint small">{tx("Principal, interest and fees are posted with the dimension loan=its code.")}</span>{/if}</div>
      </form>
    {/if}
  </section>

  {#if shown}
    <div class="grid">
      <section class="panel pad">
        <div class="row"><h2>{tx("Schedule")}</h2>
          {#if loans.length > 1}<select bind:value={pick} aria-label={tx("Loan")}>{#each loans as l (l.loanId)}<option value={l.loanId}>{l.lender}</option>{/each}</select>{/if}</div>
        <p class="faint small">{METHOD[shown.repayment.method] ?? shown.repayment.method}, {shown.repayment.instalments} instalments every {shown.repayment.everyMonths} month(s) from {date(shown.repayment.firstDue)}; matures {date(shown.maturityDate)}; {shown.dayCount}.
          {#if shown.lastAccrual}Interest accrued through {date(shown.lastAccrual)}.{/if}{#if shown.undrawn} Undrawn {inr(shown.undrawn)}.{/if}</p>
        <div class="scroll"><table class="table">
          <thead><tr><th>{tx("Due")}</th><th class="r">{tx("Opening")}</th><th class="r">{tx("Principal")}</th><th class="r">{tx("Interest")}</th><th class="r">{tx("Payment")}</th><th class="r">{tx("Closing")}</th></tr></thead>
          <tbody>{#each shown.schedule as x (x.due)}<tr><td>{date(x.due)}</td><td class="r num">{inr(x.opening)}</td><td class="r num">{inr(x.principal)}</td><td class="r num">{inr(x.interest)}</td><td class="r num strong">{inr(x.payment)}</td><td class="r num">{inr(x.closing)}</td></tr>
          {:else}<tr><td colspan="6" class="muted">{tx("Nothing outstanding.")}</td></tr>{/each}</tbody>
        </table></div>
        {#if shown.scheduleCount > shown.schedule.length}<p class="faint small">First {shown.schedule.length} of {shown.scheduleCount} instalments.</p>{/if}
        {#if shown.resets.length}<h3>{tx("Rate resets")}</h3>{#each shown.resets as r (r.from)}<p class="small">{date(r.from)}: {r.annual}% · <span class="faint">{r.reason}</span></p>{/each}{/if}
        {#if shown.security}<h3>{tx("Security")}</h3><p class="small">{shown.security}</p>{/if}
      </section>
      <section class="panel pad">
        <h2>{tx("Covenants")}</h2>
        {#each shown.covenants as c (c.covenantId)}
          <div class="item"><div class="row"><strong>{c.name}</strong><span class="small">{c.comparator === "gte" ? "≥" : "≤"} {c.threshold} · every {c.everyMonths} month(s) · {c.owner}</span></div>
            {#if c.definition}<p class="faint small">{c.definition}</p>{/if}</div>
        {:else}<p class="muted">{tx("No covenants on this loan.")}</p>{/each}
        {#if shown.testsDue.length}<p class="small late"><Icon name="alert" size={14} /> {shown.testsDue.length} test(s) due: {shown.testsDue.map((t) => `${t.name} on ${date(t.testDate)}`).join(", ")}</p>{/if}
        <h3>{tx("Results")}</h3>
        <div class="scroll"><table class="table">
          <thead><tr><th>{tx("Test date")}</th><th>{tx("Covenant")}</th><th class="r">{tx("Value")}</th><th class="r">{tx("Headroom")}</th><th>{tx("Result")}</th></tr></thead>
          <tbody>{#each shown.tests as t (t.testId)}<tr class:late={t.met !== true}><td>{date(t.testDate)}</td><td class="small">{covenant(shown.loanId, t.covenantId)}<div class="faint">{t.detail}</div></td>
            <td class="r num">{t.value ?? "—"}</td><td class="r num">{t.headroom ?? ""}</td><td class="small">{t.met === null ? "Cannot be computed" : t.met ? "Met" : "Breached"}</td></tr>
          {:else}<tr><td colspan="5" class="muted">{tx("Not tested yet.")}</td></tr>{/each}</tbody>
        </table></div>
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
  .mini { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin: 6px 0 0; }
  .mini input { max-width: 18rem; }
  .item { padding: 10px 0; border-bottom: 1px solid var(--line); }
  .item p { margin: 4px 0; }
  .tabs { display: flex; gap: 6px; flex-wrap: wrap; }
  .tabs button { background: none; border: 1px solid var(--line); border-radius: 999px; padding: 4px 12px; cursor: pointer; color: inherit; font: inherit; }
  .tabs button.on { border-color: var(--text); font-weight: 600; }
  .formgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 12px 14px; margin-top: 12px; }
  .formgrid .full { grid-column: 1 / -1; }
  .formgrid h3 { margin: 8px 0 0; }
  tr.late td, .late { color: var(--clay); }
  .ok { color: var(--sage); display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .error { color: var(--clay); display: flex; gap: 6px; align-items: center; }
  @media (max-width: 980px) { .grid { grid-template-columns: minmax(0, 1fr); } }
</style>
