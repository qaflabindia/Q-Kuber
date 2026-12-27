<script lang="ts">
  import { inr, money } from "$lib/currency.svelte";
  import { useT } from "$lib/i18n";
  const t = useT();
  import { PUBLICATION_FORMATS } from "@kuber/contracts/organisation";
  import { enhance } from "$app/forms";
  import { goto } from "$app/navigation";
  import { date } from "$lib/format";
  import Icon from "$lib/components/Icon.svelte";
  import { FINANCIAL_STATEMENT_CATALOG, type FinancialStatementKey } from "@kuber/contracts";

  let { data, form } = $props();
  let choice = $state("");
  let saving = $state(false);
  // Offer each framework once. Nothing is preselected: the framework is the person's decision.
  const frameworks = $derived(data.fw ? [...new Map(data.fw.options.map((o) => [o.label, o])).values()] : []);

  const TABS = $derived(FINANCIAL_STATEMENT_CATALOG.map(({ key }) => [key, data.bundle.statements[key].title] as const));
  type Tab = FinancialStatementKey;
  const tab = $derived((FINANCIAL_STATEMENT_CATALOG.some(({ key }) => key === data.tab) ? data.tab : "balanceSheet") as Tab);
  const st = $derived(data.bundle.statements[tab]);
  const period = $derived(data.bundle.periods[0]!);
  const STATUS = { certified: "Certified", preliminary: "Preliminary", unavailable: "Unavailable" } as const;

  // Rows grouped by section, in order.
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

  const kpis = $derived("error" in data.kpis ? null : data.kpis);
  const kpiError = $derived("error" in data.kpis ? data.kpis.error : null);
  const fmt = (unit: string, v: string | null) => v === null ? "—" : unit === "percent" ? `${v}%` : unit === "days" ? `${v} days` : unit === "months" ? `${v} mo` : unit === "paise" ? money(v, data.currencies[0], { decimals: false }) : `${v}×`;
  /** Display-only magnitude for the comparison bars (figures themselves are exact strings). */
  const mag = (unit: string, v: string | null) => v === null ? null : Math.abs(unit === "paise" ? Number(BigInt(v) / 100n) : Number(v));
  function bars(unit: string, a: string | null, b: string | null) {
    const x = mag(unit, a), y = mag(unit, b), m = Math.max(x ?? 0, y ?? 0) || 1;
    return { cur: x === null ? null : (x / m) * 100, cmp: y === null ? null : (y / m) * 100 };
  }

  const qs = (extra: Record<string, string> = {}) => new URLSearchParams({ ...data.q,...(extra.what === "kpis" ? {} : {currency:data.currency}),from:period.from, to:period.to, ...extra }).toString();
</script>

<svelte:head><title>{t("Statements · Q-Kuber")}</title></svelte:head>

<header class="top">
  <div>
    <div class="eyebrow">Statements · {data.bundle.book.framework}</div>
    <h1>{t("Financial statements")}</h1>
    <p class="muted num">{date(period.from)} – {date(period.to)}{#if data.bundle.periods[1]} · compared with {date(data.bundle.periods[1].from)} – {date(data.bundle.periods[1].to)}{/if} · in {data.currency}{#if data.bundle.translation} (translated from {data.bundle.translation.from}){/if}</p>
  </div>

</header>
{#if data.fxError}<p class="fxerr" role="alert"><Icon name="alert" size={15} /> Shown in {data.currency}: {data.fxError} <a href="/fx-rates">{t("Exchange rates")}</a></p>{/if}
<form class="compare" method="GET">
  <input type="hidden" name="from" value={period.from}/><input type="hidden" name="to" value={period.to}/><input type="hidden" name="tab" value={tab}/>
  {#if data.currencies.length > 1}<label>{t("Currency")}<select name="currency" value={data.currency}>{#each data.currencies as c (c)}<option value={c}>{c}</option>{/each}</select></label>{/if}
  <label>{t("Comparative")}<select name="comparative" value={data.q.comparative??"true"}><option value="true">{t("Include comparative")}</option><option value="false">{t("No comparative")}</option></select></label>
  <label>{t("Compare from")}<input type="date" name="compareFrom" value={data.q.compareFrom??""}/></label>
  <label>{t("Compare to")}<input type="date" name="compareTo" value={data.q.compareTo??""}/></label>
  <button class="btn">{t("Apply comparison")}</button><span class="faint">{t("Leave both dates blank to compare with the same period a year earlier.")}</span>
</form>

{#if data.fw && !data.fw.mapped}
  <section class="panel pad framework" aria-labelledby="fw-h">
    <h2 id="fw-h">{t("Choose how these books are reported")}</h2>
    {#if data.fw.locked}
      <p class="muted">{t("A period of this book is already locked or closed, so its framework can no longer change. Ask your controller to review the books.")}</p>
    {:else}
      <p class="muted">{t("These books were opened without an accounting framework, so Q-Kuber cannot group accounts into statements yet. Pick the one your statements follow; you can change it until a period is locked or closed.")}</p>
      <form method="POST" action="?/framework" class="fw-form" use:enhance={() => { saving = true; return async ({ update }) => { saving = false; await update(); }; }}>
        <div class="field">
          <label for="fw-choice">{t("Accounting framework")}</label>
          <select id="fw-choice" name="framework" bind:value={choice} required>
            <option value="" disabled>{t("Choose a framework…")}</option>
            {#each frameworks as o (o.label)}<option value={o.label}>{o.label}</option>{/each}
          </select>
        </div>
        <button class="btn primary" disabled={saving || !choice}>{saving ? "Saving…" : "Use this framework"}</button>
      </form>
      {#if frameworks.some((o) => o.status !== "approved")}
        <p class="hint faint"><Icon name="alert" size={13} /> {t("The statement layouts available today are illustrative. Figures are marked preliminary until a chartered accountant approves a layout.")}</p>
      {/if}
      {#if form?.message}<p class="error" role="alert"><Icon name="alert" size={14} /> {form.message}</p>{/if}
    {/if}
  </section>
{/if}

{#if data.bundle.mapping}
  <p class="mapping" class:illustrative={data.bundle.mapping.status !== "approved"}>
    <Icon name={data.bundle.mapping.status === "approved" ? "shield" : "alert"} size={14} />
    Mapping {data.bundle.mapping.label}
  </p>
{/if}

<nav class="tabs" aria-label={t("Statements")}>
  {#each TABS as [k, label]}
    <a href="/statements?{qs({ tab: k })}" class:active={k === tab} aria-current={k === tab ? "page" : undefined}>
      {label} <span class="dot {data.bundle.statements[k].status}" aria-hidden="true"></span>
    </a>
  {/each}
</nav>

<section class="panel sheet">
  <div class="head">
    <h2>{st.title}</h2>
    <div class="exports">
      <a class="btn quiet sm" href="/reports/writer">{t("Report writer")}</a>
      <a class="btn quiet sm" href="/statements/export?{qs({ format: 'csv' })}">{t("CSV")}</a>
      {#each PUBLICATION_FORMATS as format}<a class="btn quiet sm" href="/statements/export?{qs({ format })}">{format.toUpperCase()}</a>{/each}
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
  {/if}

  <div class="tscroll">
  <table>
    <thead><tr><th>{t("Line")}</th>{#each st.columns as c}<th class="num">{c.key === "current" ? "Current" : "Comparative"}</th>{/each}</tr></thead>
    {#each sections as s}
      <tbody>
        {#if s.name}<tr class="sec"><th colspan={st.columns.length + 1}>{s.name}</th></tr>{/if}
        {#each s.rows as r (r.key)}
          <tr class={r.kind}>
            <td>
              {#if r.accounts?.length === 1 && r.kind !== "note"}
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

<section class="panel kpis" id="kpis">
  <div class="head">
    <h2>{t("Key metrics")}</h2>
    <div class="legend">
      <span><i style="background: var(--series-in)"></i>Current</span>
      <span><i style="background: var(--series-out)"></i>Comparative</span>
      <a class="btn quiet sm" href="/statements/export?{qs({ what: 'kpis', format: 'csv' })}">{t("CSV")}</a>
      {#each PUBLICATION_FORMATS as format}<a class="btn quiet sm" href="/statements/export?{qs({ what: 'kpis', format })}">{format.toUpperCase()}</a>{/each}
    </div>
  </div>
  {#if kpiError}
    <p class="check bad" role="status"><Icon name="alert" size={16} /> Metrics unavailable: {kpiError}. This is not a zero.</p>
  {:else if kpis}
    <div class="grid">
      {#each kpis.metrics as m (m.id)}
        {@const c = m.columns[0]!}
        {@const p = m.columns[1]}
        {@const b = bars(m.unit, c.value, p?.value ?? null)}
        <article class="tile" title={[...c.reasons, ...c.notes].join("\n")}>
          <div class="tl"><span>{m.name}</span><span class="badge sm {c.status}">{STATUS[c.status as keyof typeof STATUS]}</span></div>
          <div class="val num" class:na={c.value === null}>{fmt(m.unit, c.value)}</div>
          {#if p}<div class="muted small num">vs {fmt(m.unit, p.value)}</div>{/if}
          <div class="bars" aria-hidden="true">
            <span class="bar" style="width: {b.cur ?? 0}%; background: var(--series-in)"></span>
            {#if p}<span class="bar" style="width: {b.cmp ?? 0}%; background: var(--series-out)"></span>{/if}
          </div>
          {#if c.value === null}<p class="why">{c.reasons[0]}</p>{:else if c.notes.some((n) => n.includes("PROXY"))}<p class="why">{t("Proxy basis: see the definition")}</p>{/if}
          <div class="meta muted small">v{m.version} · {m.definitionStatus} · {m.owner}</div>
        </article>
      {/each}
    </div>
    {#if kpis.withheld?.length}
      <p class="muted small" role="note">Not shown, not yet certified: {kpis.withheld.map((w) => w.name).join(", ")}. A draft metric is visible only to its owner ({[...new Set(kpis.withheld.map((w) => w.owner))].join(", ")}) until its golden test is recorded as passing.</p>
    {/if}
  {/if}
</section>

<style>
  .fxerr { color: var(--clay); display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .compare{display:flex;gap:12px;align-items:end;flex-wrap:wrap;margin-bottom:24px}.compare label{display:grid;gap:4px;font-size:12px}.compare span{font-size:12px;max-width:220px}
  .framework { display: grid; gap: 12px; margin-bottom: 20px; max-width: 46rem; padding: 22px 24px; }
  .framework h2 { margin: 0; }
  .fw-form { display: flex; flex-wrap: wrap; gap: 12px; align-items: flex-end; }
  .fw-form .field { min-width: min(100%, 15rem); }
  .framework .hint { display: flex; gap: 6px; align-items: flex-start; margin: 0; }
  .top { display: flex; justify-content: space-between; align-items: flex-end; gap: 24px; margin-bottom: 14px; flex-wrap: wrap; }
  .top h1 { margin: 8px 0 6px; }
  .top p { margin: 0; white-space: normal; }          /* the period line wraps; .num would keep it on one line */
  .mapping { display: flex; gap: 6px; align-items: center; font-size: 13px; color: var(--sage); margin: 0 0 12px; }
  .mapping.illustrative { color: var(--brass-2); }
  .tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--line); margin-bottom: 18px; flex-wrap: wrap; }
  .tabs a { padding: 10px 14px; color: var(--text-3); font-weight: 600; font-size: 14px; border-bottom: 2px solid transparent; margin-bottom: -1px; white-space: nowrap; display: flex; gap: 8px; align-items: center; }
  .tabs a:hover { color: var(--text); }
  .tabs a.active { color: var(--brass-2); border-bottom-color: var(--brass); }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--brass); }
  .dot.certified { background: var(--sage); } .dot.unavailable { background: var(--clay); }
  .sheet, .kpis { padding: 18px 28px 22px; max-width: 1040px; margin-bottom: 22px; }
  /* A statement is a table: on a narrow screen it scrolls inside its panel instead of widening the page. */
  .tscroll { overflow-x: auto; }
  @media (max-width: 640px) { .sheet, .kpis { padding: 16px 14px 20px; } }
  .head { display: flex; justify-content: space-between; align-items: center; gap: 16px; margin-bottom: 12px; }
  .exports, .legend { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .legend span { display: flex; gap: 6px; align-items: center; font-size: 12.5px; color: var(--text-2); }
  .legend i { width: 10px; height: 10px; border-radius: 2px; display: inline-block; }
  .cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr)); gap: 12px; margin-bottom: 12px; }
  .colhead { display: flex; flex-direction: column; gap: 4px; min-width: 0; } .colhead .num { text-align: left; white-space: normal; }
  .badge { align-self: flex-start; font-size: 11.5px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; padding: 3px 9px; border-radius: 999px;
    background: var(--brass-wash); color: var(--brass-2); }
  .badge.certified { background: var(--sage-wash); color: var(--sage); }
  .badge.unavailable { background: var(--clay-wash); color: var(--clay); }
  .badge.sm { font-size: 10px; padding: 2px 7px; }
  .reasons { margin: 2px 0 0; padding-left: 16px; font-size: 12.5px; color: var(--text-3); }
  .check:not(tr) { display: flex; gap: 8px; align-items: center; font-size: 13.5px; margin: 8px 0; }
  .check.bad:not(tr) { color: var(--clay); }
  table { width: 100%; border-collapse: collapse; }
  th, td { padding: 8px; text-align: left; border-bottom: 1px solid var(--line-soft); vertical-align: top; }
  thead th { font-size: 12px; color: var(--text-3); text-transform: uppercase; letter-spacing: .06em; font-weight: 600; }
  .num { text-align: right; white-space: nowrap; }
  tr.sec th { font-size: 13px; letter-spacing: .08em; text-transform: uppercase; color: var(--text-3); padding-top: 18px; font-weight: 600; }
  tr.subtotal td { color: var(--text-2); font-weight: 600; border-top: 1px dashed var(--line); }
  tr.total td { font-weight: 700; border-top: 1px solid var(--line); }
  tr.exception td { color: var(--clay); background: var(--clay-wash); }
  tr.check td { color: var(--text-3); font-size: 13px; }
  td a:hover { color: var(--brass-2); }
  .neg { color: var(--clay); }
  .small { font-size: 12.5px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 12px; }
  .tile { background: var(--ink-2); border: 1px solid var(--line); border-radius: var(--r-md); padding: 14px; display: flex; flex-direction: column; gap: 6px; }
  .tl { display: flex; justify-content: space-between; gap: 8px; font-size: 13px; color: var(--text-2); font-weight: 600; }
  .val { font-family: var(--serif); font-size: 26px; }
  .val.na { color: var(--text-3); }
  .bars { display: flex; flex-direction: column; gap: 3px; margin-top: 2px; }
  .bar { height: 5px; border-radius: 3px; min-width: 2px; }
  .why { margin: 0; font-size: 12px; color: var(--clay); }
  .meta { margin-top: auto; }
</style>
