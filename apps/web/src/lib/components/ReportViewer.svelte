<script lang="ts">
  // The full-screen view of a report: one tab per table, scrolls both ways with the heading row and first column
  // held in place, pages, search, a chart, and Excel and PDF downloads. A <dialog> so it sits above every panel.
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { onMount } from "svelte";
  import { cellNumber, cellText, chartOf, numericColumns, periodsAcross, scaledText, type ReportTable, type Unit } from "$lib/report";
  import { downloadPdf } from "$lib/pdf-download";
  import { downloadWorkbook } from "$lib/xlsx-download";
  import ReportChart from "./ReportChart.svelte";

  let { title, tables, view = "table", onclose }: { title: string; tables: ReportTable[]; view?: "table" | "chart"; onclose: () => void } = $props();

  let dialog: HTMLDialogElement;
  let tab = $state(0), page = $state(0), size = $state(100), query = $state("");
  let mode = $state<"table" | "chart">("table");
  let picked = $state<string[]>([]);
  let swapped = $state(false);
  let unit = $state<Unit>(""), yoy = $state(true);
  $effect.pre(() => { mode = view; });

  const shown = $derived(tables.filter((t) => t.rows.length));
  const table = $derived(shown[Math.min(tab, shown.length - 1)]);
  const numbers = $derived(table ? numericColumns(table) : []);
  const changes = $derived(table?.columns?.flatMap((c, i) => (i && /yoy/i.test(c) ? [i] : [])) ?? []);
  /** The columns on screen: all of them, or without the YoY % ones. Downloads always carry everything. */
  const visible = $derived(Array.from({ length: table?.columns?.length ?? Math.max(1, ...(table?.rows.map((r) => r.length) ?? [])) }, (_, i) => i).filter((i) => yoy || !changes.includes(i)));
  const found = $derived.by(() => {
    if (!table) return [];
    const q = query.trim().toLowerCase();
    return q ? table.rows.filter((r) => r.some((v, i) => cellText(v, i, table.money).toLowerCase().includes(q))) : table.rows;
  });
  const pages = $derived(size ? Math.max(1, Math.ceil(found.length / size)) : 1);
  const rows = $derived(size ? found.slice(page * size, (page + 1) * size) : found);
  const across = $derived(table ? periodsAcross(table) !== swapped : false);
  const chart = $derived(table ? chartOf(table, across, picked) : null);
  const negative = (v: unknown, i: number) => (cellNumber(v, i, table?.money) ?? 0) < 0;

  function open(i: number) { tab = i; page = 0; query = ""; picked = []; swapped = false; }
  const toggle = (name: string) => {
    const current = chart?.series.map((s) => s.name) ?? [];
    picked = current.includes(name) ? current.filter((n) => n !== name) : [...current, name].slice(-6);
  };

  onMount(() => { dialog.showModal(); });
</script>

<dialog bind:this={dialog} {onclose} aria-label={title}>
  <header>
    <h2>{title}</h2>
    <div class="actions">
      <div class="seg" role="group" aria-label={tx("View")}>
        <button type="button" class:on={mode === "table"} onclick={() => (mode = "table")}>{tx("Table")}</button>
        <button type="button" class:on={mode === "chart"} onclick={() => (mode = "chart")}>{tx("Chart")}</button>
      </div>
      <button type="button" class="btn sm" onclick={() => downloadWorkbook(title, shown)}>{tx("Download Excel")}</button>
      <button type="button" class="btn sm" onclick={() => downloadPdf(title, shown)}>{tx("Download PDF")}</button>
      <button type="button" class="btn quiet sm" onclick={() => dialog.close()}>{tx("Close")}</button>
    </div>
  </header>

  {#if shown.length > 1}
    <nav aria-label={tx("Sections")}>
      {#each shown as t, i}<button type="button" class:on={i === tab} aria-current={i === tab} onclick={() => open(i)}>{t.title}</button>{/each}
    </nav>
  {/if}

  {#if table}
    {#if mode === "table"}
      <div class="bar">
        <input type="search" placeholder={tx("Search these rows")} aria-label={tx("Search these rows")} bind:value={query} oninput={() => (page = 0)} />
        <span class="count">{found.length} {tx("rows")}</span>
        {#if table.money?.length}<label class="opt">{tx("Amounts in")}
          <select bind:value={unit}><option value="">{tx("Rupees")}</option><option value="L">{tx("Lakhs")}</option><option value="Cr">{tx("Crores")}</option></select>
        </label>{/if}
        {#if changes.length}<label class="opt"><input type="checkbox" bind:checked={yoy} /> {tx("Show YoY %")}</label>{/if}
      </div>
      <div class="grid">
        <table>
          {#if table.columns}<thead><tr>{#each visible as i}<th class:r={numbers.includes(i)}>{changes.includes(i) ? "YoY %" : table.columns[i]}</th>{/each}</tr></thead>{/if}
          <tbody>
            {#each rows as r}
              <tr class:total={/^(total|net )/i.test(String(r[0] ?? ""))}>
                {#each visible as i}<td class:r={numbers.includes(i)} class:neg={i > 0 && negative(r[i], i)} class:pct={changes.includes(i)}>{scaledText(r[i], i, table.money, unit)}</td>{/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      <footer>
        <label>{tx("Rows per page")}
          <select bind:value={size} onchange={() => (page = 0)}>{#each [25, 50, 100, 500] as n}<option value={n}>{n}</option>{/each}<option value={0}>{tx("All")}</option></select>
        </label>
        <div class="pager">
          <button type="button" class="btn quiet sm" disabled={page === 0} onclick={() => (page = 0)}>{tx("First")}</button>
          <button type="button" class="btn quiet sm" disabled={page === 0} onclick={() => (page -= 1)}>{tx("Previous")}</button>
          <span>{tx("Page")} {page + 1} / {pages}</span>
          <button type="button" class="btn quiet sm" disabled={page >= pages - 1} onclick={() => (page += 1)}>{tx("Next")}</button>
          <button type="button" class="btn quiet sm" disabled={page >= pages - 1} onclick={() => (page = pages - 1)}>{tx("Last")}</button>
        </div>
      </footer>
    {:else}
      <div class="chartpane">
        {#if chart?.options.length}
          <fieldset><legend>{tx("Lines to draw (up to 6)")}</legend>
            {#each chart.options as name}<label><input type="checkbox" checked={chart.series.some((s) => s.name === name)} onchange={() => toggle(name)} /> {name}</label>{/each}
          </fieldset>
        {/if}
        <div class="draw">
          {#if chart}
            {#if numbers.length > 1}<button type="button" class="btn quiet sm" onclick={() => { swapped = !swapped; picked = []; }}>{tx("Swap rows and columns")}</button>{/if}
            <ReportChart {chart} />
          {:else}<p class="empty">{tx("This table has no figures to draw.")}</p>{/if}
        </div>
      </div>
    {/if}
  {:else}<p class="empty">{tx("No rows.")}</p>{/if}
</dialog>

<style>
  dialog { width: min(1280px, 96vw); height: 92vh; max-width: none; max-height: none; padding: 0; display: flex; flex-direction: column;
    background: var(--ink-1); color: var(--text); border: 1px solid var(--line-strong); border-radius: var(--r-lg); }
  dialog:not([open]) { display: none; }
  dialog::backdrop { background: rgb(var(--scrim-rgb) / 0.7); }
  header { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; padding: 14px 18px; border-bottom: 1px solid var(--line); }
  h2 { margin: 0; font: 500 19px var(--serif); }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .seg, nav { display: flex; gap: 4px; }
  nav { overflow-x: auto; padding: 8px 18px 0; flex: none; }
  .seg button, nav button { border: 1px solid var(--line); background: transparent; color: var(--text-2); padding: 6px 12px; border-radius: var(--r-sm); cursor: pointer; white-space: nowrap; font: 12px var(--sans); }
  .seg button.on, nav button.on { background: var(--brass-wash); border-color: var(--brass); color: var(--text); }
  .bar { display: flex; gap: 12px; align-items: center; padding: 10px 18px; }
  .bar input { width: min(320px, 60vw); }
  .count { color: var(--text-3); font-size: 12px; }
  .grid { flex: 1; min-height: 0; overflow: auto; border-top: 1px solid var(--line); scrollbar-gutter: stable; }
  table { border-collapse: separate; border-spacing: 0; min-width: 100%; font: 13px var(--sans); }
  th, td { padding: 7px 14px; border-bottom: 1px solid var(--line-soft); white-space: nowrap; text-align: left; }
  thead th { position: sticky; top: 0; background: var(--ink-2); z-index: 2; font-weight: 600; border-bottom: 1px solid var(--line-strong); }
  td:first-child, th:first-child { position: sticky; left: 0; background: var(--ink-1); z-index: 1; border-right: 1px solid var(--line); max-width: 340px; overflow: hidden; text-overflow: ellipsis; }
  thead th:first-child { z-index: 3; background: var(--ink-2); }
  .r { text-align: right; font-variant-numeric: tabular-nums; }
  .neg { color: var(--clay); }
  .pct { font-size: 12px; color: var(--text-2); }
  .pct.neg { color: var(--clay); }
  .opt { display: flex; flex-direction: row; gap: 6px; align-items: center; font-size: 12px; color: var(--text-2); white-space: nowrap; margin: 0; }
  .opt input, .opt select { width: auto; margin: 0; }
  tr.total td { font-weight: 700; }
  footer { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 10px; align-items: center; padding: 10px 18px; border-top: 1px solid var(--line); font-size: 12px; color: var(--text-2); }
  .pager { display: flex; gap: 6px; align-items: center; }
  .chartpane { flex: 1; min-height: 0; display: flex; gap: 14px; padding: 14px 18px; }
  fieldset { flex: none; width: 240px; overflow: auto; border: 1px solid var(--line); border-radius: var(--r-md); font-size: 12px; margin: 0; }
  fieldset label { display: flex; gap: 7px; padding: 4px 0; }
  .draw { flex: 1; min-width: 0; overflow: auto; }
  .empty { padding: 18px; color: var(--text-3); }
  @media (max-width: 700px) { dialog { width: 100vw; height: 100dvh; border-radius: 0; } .chartpane { flex-direction: column; } fieldset { width: auto; max-height: 130px; } }
</style>
