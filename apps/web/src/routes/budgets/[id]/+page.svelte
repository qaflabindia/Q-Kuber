<script lang="ts">
  import { inr } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { enhance } from "$app/forms";
  import Icon from "$lib/components/Icon.svelte";
  

  let { data, form } = $props();
  const f = $derived(form as { done?: string; message?: string } | null);
  const t = $derived(data.table);
  const v = $derived(t.version);
  let busy = $state(false);
  let showRef = $state(true);
  let showEmpty = $state(false);
  const KIND: Record<string, string> = { budget: "Budget", forecast: "Forecast", scenario: "Scenario" };
  const NATURE: Record<string, string> = { income: "Income", expense: "Expenses", asset: "Capital spending" };
  const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const label = (m: string) => `${MON[Number(m.slice(5, 7)) - 1]} ${m.slice(2, 4)}`;
  const fy = (from: string, to: string) => `FY ${from.slice(0, 4)}-${to.slice(2, 4)}`;
  /** Rupees without paise: a budget is read in whole rupees. */
  const r = (p: string | bigint) => { const x = typeof p === "bigint" ? p : BigInt(p || "0"); return x === 0n ? "–" : inr((x / 100n) * 100n).replace(/\.00$/, ""); };
  const growth = (now: string, then: string) => { const a = BigInt(now), b = BigInt(then); if (b === 0n) return ""; const g = Number(((a - b) * 10000n) / b) / 100; return `${g >= 0 ? "+" : ""}${g.toFixed(1)}%`; };
  const groups = $derived(["income", "expense", "asset"].map((n) => ({ nature: n, rows: t.rows.filter((x) => x.nature === n && (showEmpty || x.planned || BigInt(x.referenceTotal) !== 0n)) })).filter((g) => g.rows.length));
  const sub = (n: string): { plan: string[]; ref: string[]; pt: string; rt: string } => n === "income"
    ? { plan: t.totals.income, ref: t.totals.referenceIncome, pt: t.totals.incomeTotal, rt: t.totals.referenceIncomeTotal }
    : n === "expense" ? { plan: t.totals.expense, ref: t.totals.referenceExpense, pt: t.totals.expenseTotal, rt: t.totals.referenceExpenseTotal }
    : { plan: t.totals.capital, ref: t.totals.capital.map(() => "0"), pt: t.totals.capitalTotal, rt: "0" };
  const unplanned = $derived(t.months.length - t.monthsPlanned);
  const canWithdraw = $derived(v.status === "submitted" && (data.session?.principal === v.preparedBy || data.session?.principal === v.submittedBy));
  const canSubmit = $derived((v.status === "draft" || v.status === "rejected") && t.rows.some((x) => x.planned));
  const submit = () => { busy = true; return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => { busy = false; await update({ reset: false }); }; };
  function csv() {
    const head = ["Account", "Segment", "Nature", ...t.months, "Total", `${fy(t.reference.from, t.reference.to)} actual`];
    const rows = t.rows.map((x) => [x.name, x.segment ?? "", x.nature, ...x.plan.map((p) => (Number(p) / 100).toFixed(2)), (Number(x.planTotal) / 100).toFixed(2), (Number(x.referenceTotal) / 100).toFixed(2)]);
    const text = [head, ...rows].map((row) => row.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
    a.download = `${v.name.replace(/[^\w.-]+/g, "-")}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }
</script>

<svelte:head><title>{v.name} · Budgets · Q-Kuber</title></svelte:head>

<header class="top">
  <a class="back" href="/budgets"><Icon name="arrow-left" size={14} /> {tx("Budgets")}</a>
  <div class="eyebrow">{KIND[v.kind]} · {fy(v.fiscalYearFrom, v.fiscalYearTo)}</div>
  <h1>{v.name}</h1>
  <p class="muted">
    <span class="tag {v.status}">{v.status}</span>
    Prepared by {v.preparedBy}{v.submittedBy ? ` · submitted by ${v.submittedBy}` : ""}{v.decidedBy ? ` · decided by ${v.decidedBy}` : ""}
    {#if v.kind === "budget"} · {v.control === "hard" ? "hard limit" : v.control === "soft" ? "soft limit" : "no spending control"}{/if}
  </p>
  {#if v.assumptions}<p class="faint small">Assumptions: {v.assumptions}</p>{/if}
  {#if v.note}<p class="faint small">Note: {v.note}</p>{/if}
</header>

<section class="cards">
  <div class="card"><div class="k">{tx("Income")}</div><div class="n">{r(t.totals.incomeTotal)}</div><div class="faint small">{growth(t.totals.incomeTotal, t.totals.referenceIncomeTotal)} on {fy(t.reference.from, t.reference.to)}</div></div>
  <div class="card"><div class="k">{tx("Expenses")}</div><div class="n">{r(t.totals.expenseTotal)}</div><div class="faint small">{growth(t.totals.expenseTotal, t.totals.referenceExpenseTotal)} on {fy(t.reference.from, t.reference.to)}</div></div>
  <div class="card"><div class="k">{tx("Profit")}</div><div class="n">{r(t.totals.netTotal)}</div><div class="faint small">{fy(t.reference.from, t.reference.to)} actual {r(t.totals.referenceNetTotal)}</div></div>
  {#if BigInt(t.totals.capitalTotal) !== 0n}<div class="card"><div class="k">{tx("Capital spending")}</div><div class="n">{r(t.totals.capitalTotal)}</div></div>{/if}
</section>

{#if unplanned > 0}
  <p class="warn panel pad small"><Icon name="alert" size={14} /> {t.monthsPlanned} of {t.months.length} months have figures; {unplanned} {unplanned === 1 ? "month is" : "months are"} empty. A whole-year {KIND[v.kind].toLowerCase()} has a figure for every month.</p>
{/if}
{#if f?.done}<p class="ok"><Icon name="check" size={14} /> {f.done}</p>{/if}
{#if f?.message}<p class="error"><Icon name="alert" size={14} /> {f.message}</p>{/if}

<section class="panel pad">
  <div class="row">
    <h2>{tx("Month by month")}</h2>
    <div class="tools">
      <label class="small"><input type="checkbox" bind:checked={showRef} /> {fy(t.reference.from, t.reference.to)} actuals</label>
      <label class="small"><input type="checkbox" bind:checked={showEmpty} /> {tx("Accounts with no figures")}</label>
      <button class="btn quiet sm" onclick={csv}>{tx("Download CSV")}</button>
      {#if canSubmit}
        <form method="POST" action="?/submit" use:enhance={submit}><button class="btn primary sm" disabled={busy}>{tx("Submit for approval")}</button></form>
      {/if}
      {#if canWithdraw}
        <form method="POST" action="?/withdraw" use:enhance={submit} class="withdraw">
          <input name="reason" required minlength="3" maxlength="1000" placeholder={tx("Why withdraw it?")} aria-label={tx("Reason for withdrawing")} />
          <button class="btn quiet sm" disabled={busy}>{tx("Withdraw")}</button>
        </form>
      {/if}
    </div>
  </div>
  <div class="scroll">
    <table class="table grid">
      <thead>
        <tr><th class="acct">{tx("Account")}</th>{#each t.months as m (m)}<th class="r">{label(m)}</th>{/each}<th class="r tot">{tx("Total")}</th>{#if showRef}<th class="r ref">{fy(t.reference.from, t.reference.to)}</th><th class="r ref">{tx("Change")}</th>{/if}</tr>
      </thead>
      {#each groups as g (g.nature)}
        {@const s = sub(g.nature)}
        <tbody>
          <tr class="group"><th class="acct" colspan={t.months.length + (showRef ? 4 : 2)}>{NATURE[g.nature]}</th></tr>
          {#each g.rows as x (x.accountId + (x.segment ?? ""))}
            <tr>
              <td class="acct" title={[x.owner && `Owner: ${x.owner}`, x.driver && `Driver: ${x.driver}`].filter(Boolean).join(" · ")}>{x.name}{x.segment ? ` / ${x.segment}` : ""}</td>
              {#each x.plan as p, i (i)}<td class="r num" title={showRef ? `${label(t.reference.months[i]!)} actual ${r(x.reference[i]!)}` : ""}>{r(p)}</td>{/each}
              <td class="r num tot">{r(x.planTotal)}</td>
              {#if showRef}<td class="r num ref">{r(x.referenceTotal)}</td><td class="r num ref">{growth(x.planTotal, x.referenceTotal)}</td>{/if}
            </tr>
            {#if showRef}
              <tr class="refrow"><td class="acct faint small">{fy(t.reference.from, t.reference.to)} actual</td>{#each x.reference as p, i (i)}<td class="r num faint small">{r(p)}</td>{/each}<td class="r num faint small tot">{r(x.referenceTotal)}</td><td class="ref"></td><td class="ref"></td></tr>
            {/if}
          {/each}
          <tr class="subtotal"><td class="acct">Total {NATURE[g.nature].toLowerCase()}</td>{#each s.plan as p, i (i)}<td class="r num">{r(p)}</td>{/each}<td class="r num tot">{r(s.pt)}</td>{#if showRef}<td class="r num ref">{r(s.rt)}</td><td class="r num ref">{growth(s.pt, s.rt)}</td>{/if}</tr>
        </tbody>
      {/each}
      <tfoot>
        <tr class="net"><td class="acct">{tx("Profit (income − expenses)")}</td>{#each t.totals.net as p, i (i)}<td class="r num">{r(p)}</td>{/each}<td class="r num tot">{r(t.totals.netTotal)}</td>{#if showRef}<td class="r num ref">{r(t.totals.referenceNetTotal)}</td><td class="r num ref">{growth(t.totals.netTotal, t.totals.referenceNetTotal)}</td>{/if}</tr>
      </tfoot>
    </table>
  </div>
  {#if !t.rows.length}<p class="muted">{tx("This version has no lines yet, and the reference year has no actuals.")}</p>{/if}
  <p class="faint small">Amounts in rupees. Actuals come from the ledger for {fy(t.reference.from, t.reference.to)}, the latest whole fiscal year before this one; the version never holds an actual.</p>
</section>

<style>
  .top { margin-bottom: 18px; }
  .top h1 { margin: 6px 0; }
  .top p { margin: 4px 0; max-width: 90ch; }
  .back { display: inline-flex; gap: 6px; align-items: center; font-size: 13px; color: var(--text-2); margin-bottom: 8px; }
  .pad { padding: 18px 20px; }
  .panel { margin-bottom: 16px; }
  .warn { border-color: var(--clay); color: var(--clay); display: flex; gap: 6px; align-items: center; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr)); gap: 12px; margin-bottom: 16px; }
  .card { border: 1px solid var(--line); border-radius: 12px; padding: 14px 16px; }
  .card .k { font-size: 12px; text-transform: uppercase; letter-spacing: .06em; color: var(--text-2); }
  .card .n { font-size: 22px; font-variant-numeric: tabular-nums; margin: 4px 0; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 10px; }
  .row h2 { margin: 0; }
  .tools { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
  .tools form { margin: 0; }
  .tools form.withdraw { display: flex; gap: 6px; }
  .tools form.withdraw input { min-width: 180px; }
  .scroll { overflow-x: auto; }
  .grid { font-size: 13px; border-collapse: collapse; min-width: 100%; }
  .grid th, .grid td { padding: 6px 8px; white-space: nowrap; }
  .grid .acct { position: sticky; left: 0; background: var(--ink-1); text-align: left; min-width: 12rem; z-index: 1; }
  .num { font-variant-numeric: tabular-nums; }
  .r { text-align: right; }
  .tot { font-weight: 600; border-left: 1px solid var(--line); }
  .ref { color: var(--text-2); border-left: 1px solid var(--line); }
  .group th { font-size: 12px; text-transform: uppercase; letter-spacing: .06em; color: var(--text-2); padding-top: 14px; }
  .refrow td { padding-top: 0; border-top: 0; }
  .subtotal td { font-weight: 600; border-top: 1px solid var(--line); }
  .net td { font-weight: 700; border-top: 2px solid var(--line); }
  .tag { font-size: 12px; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--line); color: var(--text-2); margin-right: 6px; }
  .tag.approved { color: var(--sage); border-color: var(--sage); }
  .tag.submitted { color: var(--brass); border-color: var(--brass); }
  .tag.rejected { color: var(--clay); border-color: var(--clay); }
  .ok { color: var(--sage); display: flex; gap: 6px; align-items: center; }
  .error { color: var(--clay); display: flex; gap: 6px; align-items: center; }
</style>
