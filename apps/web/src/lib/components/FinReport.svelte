<script lang="ts">
  import { inr, money } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const t = useT();
  import PublicationLinks from "$lib/components/PublicationLinks.svelte";
  // FIN-RPT-01: a mapped statement (cash flow or fund flow) on the Reports menu, in the layout of the book's framework.
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { date } from "$lib/format";
  import Icon from "$lib/components/Icon.svelte";
  import type { FinStatement } from "$lib/server/api";

  type Data = { which: "cashFlow" | "fundFlow"; statement: FinStatement; periods: { from: string; to: string }[]; framework: string;
    mapping: { label: string; status: string } | null; mapped: boolean; currency: string; currencies: string[]; fxError: string | null };
  let { data }: { data: Data } = $props();

  const st = $derived(data.statement);
  const period = $derived(data.periods[0]!);
  const STATUS = { certified: "Certified", preliminary: "Preliminary", unavailable: "Unavailable" } as const;
  const REPORTS = [["/reports/profit-and-loss", "Profit and Loss account"], ["/reports/balance-sheet", "Balance sheet"], ["/reports/trial-balance", "Trial balance"],
    ["/reports/cash-flow", "Cash flow"], ["/reports/fund-flow", "Fund flow"]] as const;
  const here = $derived(page.url.pathname);

  const sections = $derived.by(() => {
    const out: { name: string; rows: typeof st.rows }[] = [];
    for (const r of st.rows) {
      const name = r.section ?? (r.group ?? "");
      let s = out.at(-1);
      if (!s || s.name !== name) out.push((s = { name, rows: [] }));
      s.rows.push(r);
    }
    return out;
  });
  const failedChecks = $derived(st.checks.filter((c) => !c.ok));

  let from = $state(""), to = $state(""), currency = $state("");
  $effect(() => { from = period.from; to = period.to; currency = data.currency; });
  const qs = (extra: Record<string, string> = {}) => new URLSearchParams({ from, to, ...(currency ? { currency } : {}), ...extra }).toString();
  function apply(e: SubmitEvent) { e.preventDefault(); goto(`${here}?${qs()}`, { keepFocus: true, noScroll: true }); }
</script>

<svelte:head><title>{data.which === "cashFlow" ? "Cash flow" : "Fund flow"} · Q-Kuber</title></svelte:head>

<header class="top">
  <div>
    <div class="eyebrow">Reports · {data.framework}</div>
    <h1>{data.which === "cashFlow" ? "Cash flow statement" : "Fund flow statement"}</h1>
    <p class="muted num">{date(period.from)} – {date(period.to)}{#if data.periods[1]} · compared with {date(data.periods[1].from)} – {date(data.periods[1].to)}{/if} · in {data.currency}</p>
  </div>
  <form class="period" onsubmit={apply}>
    {#if data.currencies.length > 1}<div class="field"><label for="ccy">{t("Currency")}</label><select id="ccy" bind:value={currency}>{#each data.currencies as c (c)}<option value={c}>{c}</option>{/each}</select></div>{/if}
    <div class="field"><label for="from">{t("From")}</label><input id="from" type="date" bind:value={from} /></div>
    <div class="field"><label for="to">{t("To")}</label><input id="to" type="date" bind:value={to} /></div>
    <button class="btn">{t("Update")}</button>
  </form>
<PublicationLinks params={{report: data.which === "cashFlow" ? "cash-flow" : "fund-flow", from:period.from,to:period.to,currency:data.currency}} />
</header>
{#if data.fxError}<p class="fxerr" role="alert"><Icon name="alert" size={15} /> Shown in {data.currency}: {data.fxError} <a href="/fx-rates">{t("Exchange rates")}</a></p>{/if}

<nav class="tabs" aria-label={t("Reports")}>
  {#each REPORTS as [href, label]}
    <a {href} class:active={href === here} aria-current={href === here ? "page" : undefined}>{label}</a>
  {/each}
  <a href="/statements">{t("Mapped statements & KPIs")}</a>
</nav>

{#if !data.mapped}
  <p class="check bad" role="status"><Icon name="alert" size={16} /> <span>These books have no reporting framework yet, so accounts cannot be grouped into this statement. <a href="/statements">{t("Choose the framework")}</a> (Indian AS or Ind AS, IFRS, UK GAAP or US GAAP).</span></p>
{:else if data.mapping}
  <p class="mapping" class:illustrative={data.mapping.status !== "approved"}>
    <Icon name={data.mapping.status === "approved" ? "shield" : "alert"} size={14} /> {st.title} · layout {data.mapping.label}
  </p>
{/if}

<section class="panel sheet">
  <div class="head">
    <h2>{st.title}</h2>
    <div class="exports">
      <a class="btn quiet sm" href="/statements/export?{qs({ format: 'csv' })}">{t("CSV")}</a>
      <a class="btn quiet sm" href="/statements/export?{qs({ format: 'json' })}">{t("JSON")}</a>
    </div>
  </div>

  <div class="cols">
    {#each st.columns as c}
      <div class="colhead">
        <span class="badge {c.status}">{STATUS[c.status]}</span>
        <span class="muted num">{c.key === "current" ? "Current" : "Comparative"} · {date(c.from)} – {date(c.to)}</span>
        {#if c.reasons.length}<ul class="reasons">{#each c.reasons as r}<li>{r}</li>{/each}</ul>{/if}
      </div>
    {/each}
  </div>

  {#if failedChecks.length}
    <div class="check bad" role="alert"><Icon name="alert" size={16} /> {failedChecks.map((c) => `${c.label} (${c.column})`).join("; ")}</div>
  {:else if st.checks.length}
    <div class="check" role="status"><Icon name="shield" size={16} /> {st.checks.map((c) => c.label).filter((v, i, a) => a.indexOf(v) === i).join(" · ")}</div>
  {/if}

  <div class="tscroll">
  <table>
    <thead><tr><th>{t("Particulars")}</th>{#each st.columns as c}<th class="num">{c.key === "current" ? "Current" : "Comparative"}</th>{/each}</tr></thead>
    {#each sections as s}
      <tbody>
        {#if s.name}<tr class="sec"><th colspan={st.columns.length + 1}>{s.name}</th></tr>{/if}
        {#each s.rows as r (r.key)}
          <tr class={r.kind}>
            <td>
              {#if r.accounts?.length === 1}
                <a href="/ledger/{encodeURIComponent(r.accounts[0]!)}?from={period.from}&to={period.to}">{r.label}</a>
              {:else}{r.label}{/if}
              {#if r.text}<div class="muted small">{r.text}</div>{/if}
            </td>
            {#each r.amounts as a, i}
              <td class="num" class:neg={a?.startsWith("-")}>
                {#if st.columns[i]!.status === "unavailable"}<span class="muted">{t("unavailable")}</span>{:else if a === null}{:else}{money(a, data.currency)}{/if}
              </td>
            {/each}
          </tr>
        {/each}
      </tbody>
    {/each}
  </table>
  </div>
</section>

<style>
  .fxerr { color: var(--clay); display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .top { display: flex; justify-content: space-between; align-items: flex-end; gap: 24px; margin-bottom: 18px; flex-wrap: wrap; }
  .top h1 { margin: 8px 0 6px; }
  .top p { margin: 0; white-space: normal; }
  .period { display: flex; gap: 10px; align-items: flex-end; flex-wrap: wrap; }
  .period .field { width: 160px; max-width: 100%; }
  .tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--line); margin-bottom: 18px; flex-wrap: wrap; }
  .tabs a { padding: 10px 14px; color: var(--text-3); font-weight: 600; font-size: 14px; border-bottom: 2px solid transparent; margin-bottom: -1px; white-space: nowrap; }
  .tabs a:hover { color: var(--text); }
  .tabs a.active { color: var(--brass-2); border-bottom-color: var(--brass); }
  .mapping { display: flex; gap: 6px; align-items: center; font-size: 13px; color: var(--sage); margin: 0 0 12px; }
  .mapping.illustrative { color: var(--brass-2); }
  .sheet { padding: 18px 28px 22px; max-width: 1040px; margin-bottom: 22px; }
  .tscroll { overflow-x: auto; }
  @media (max-width: 640px) { .sheet { padding: 16px 14px 20px; } }
  .head { display: flex; justify-content: space-between; align-items: center; gap: 16px; margin-bottom: 12px; }
  .exports { display: flex; gap: 8px; align-items: center; }
  .cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr)); gap: 12px; margin-bottom: 12px; }
  .colhead { display: flex; flex-direction: column; gap: 4px; min-width: 0; } .colhead .num { text-align: left; white-space: normal; }
  .badge { align-self: flex-start; font-size: 11.5px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; padding: 3px 9px; border-radius: 999px;
    background: var(--brass-wash); color: var(--brass-2); }
  .badge.certified { background: var(--sage-wash); color: var(--sage); }
  .badge.unavailable { background: var(--clay-wash); color: var(--clay); }
  .reasons { margin: 2px 0 0; padding-left: 16px; font-size: 12.5px; color: var(--text-3); }
  .check:not(tr) { display: flex; gap: 8px; align-items: baseline; font-size: 13.5px; margin: 8px 0; color: var(--sage); }
  .check.bad:not(tr) { color: var(--clay); }
  .check a { text-decoration: underline; }
  table { width: 100%; border-collapse: collapse; }
  th, td { padding: 8px; text-align: left; border-bottom: 1px solid var(--line-soft); vertical-align: top; }
  thead th { font-size: 12px; color: var(--text-3); text-transform: uppercase; letter-spacing: .06em; font-weight: 600; }
  .num { text-align: right; white-space: nowrap; }
  tr.sec th { font-size: 13px; letter-spacing: .08em; text-transform: uppercase; color: var(--text-3); padding-top: 18px; font-weight: 600; }
  tr.subtotal td { color: var(--text-2); font-weight: 600; border-top: 1px dashed var(--line); }
  tr.total td { font-weight: 700; border-top: 1px solid var(--line); }
  tr.exception td { color: var(--clay); background: var(--clay-wash); }
  tr.check td, tr.note td { color: var(--text-3); font-size: 13px; }
  td a:hover { color: var(--brass-2); }
  .neg { color: var(--clay); }
  .small { font-size: 12.5px; }
</style>
