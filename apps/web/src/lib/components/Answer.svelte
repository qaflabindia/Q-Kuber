<script lang="ts">
  // An answer drawn as headings, lists and real tables instead of the model's raw text. A table scrolls both ways
  // and opens in the report viewer for pages, a chart, Excel and PDF. Nothing is rendered as HTML.
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { cellNumber, inline, numericColumns, parseAnswer, type ReportTable } from "$lib/report";
  import ReportViewer from "./ReportViewer.svelte";

  let { text, error = false }: { text: string; error?: boolean } = $props();
  const blocks = $derived(parseAnswer(text ?? ""));
  let viewing = $state<{ table: ReportTable; view: "table" | "chart" } | null>(null);
</script>

{#snippet line(s: string)}{#each inline(s) as part}{#if part.mark === "b"}<strong>{part.text}</strong>{:else if part.mark === "code"}<code>{part.text}</code>{:else}{part.text}{/if}{/each}{/snippet}

<div class="answer-blocks" class:error>
  {#each blocks as b}
    {#if b.type === "p"}<p>{@render line(b.text)}</p>
    {:else if b.type === "h"}<h4>{@render line(b.text)}</h4>
    {:else if b.type === "list"}
      {#if b.ordered}<ol>{#each b.items as i}<li>{@render line(i)}</li>{/each}</ol>{:else}<ul>{#each b.items as i}<li>{@render line(i)}</li>{/each}</ul>{/if}
    {:else if b.type === "code"}<pre>{b.text}</pre>
    {:else}
      {@const numbers = numericColumns(b.table)}
      <figure>
        <div class="grid">
          <table>
            <thead><tr>{#each b.table.columns ?? [] as c, i}<th class:r={numbers.includes(i)}>{c}</th>{/each}</tr></thead>
            <tbody>{#each b.table.rows.slice(0, 100) as r}<tr>{#each r as v, i}<td class:r={numbers.includes(i)} class:neg={i > 0 && (cellNumber(v, i) ?? 0) < 0}>{v}</td>{/each}</tr>{/each}</tbody>
          </table>
        </div>
        <figcaption>
          <button type="button" class="btn quiet sm" onclick={() => (viewing = { table: b.table, view: "table" })}>{tx("Open full view")}</button>
          {#if numbers.length}<button type="button" class="btn quiet sm" onclick={() => (viewing = { table: b.table, view: "chart" })}>{tx("Chart")}</button>{/if}
          {#if b.table.rows.length > 100}<span>{b.table.rows.length - 100} {tx("more rows in the full view")}</span>{/if}
        </figcaption>
      </figure>
    {/if}
  {/each}
</div>

{#if viewing}<ReportViewer title={viewing.table.title} tables={[viewing.table]} view={viewing.view} onclose={() => (viewing = null)} />{/if}

<style>
  .answer-blocks { min-width: 0; overflow-wrap: anywhere; }
  .answer-blocks.error { color: var(--clay); }
  p { margin: 3px 0 10px; white-space: pre-line; }
  p:last-child { margin-bottom: 0; }
  h4 { margin: 14px 0 6px; font-size: 1em; }
  ul, ol { margin: 4px 0 10px; padding-left: 22px; }
  code, pre { font-family: ui-monospace, Menlo, monospace; font-size: 0.82em; }
  pre { overflow: auto; max-height: 320px; padding: 10px; border: 1px solid var(--line); border-radius: var(--r-sm); white-space: pre; }
  figure { margin: 8px 0 14px; }
  .grid { overflow: auto; max-height: 380px; border: 1px solid var(--line); border-radius: var(--r-sm); }
  table { border-collapse: separate; border-spacing: 0; min-width: 100%; font: 13px/1.4 var(--sans); }
  th, td { padding: 6px 12px; text-align: left; white-space: nowrap; overflow-wrap: normal; border-bottom: 1px solid var(--line-soft); }
  thead th { position: sticky; top: 0; background: var(--ink-2); z-index: 2; }
  th:first-child, td:first-child { position: sticky; left: 0; background: var(--ink-1); z-index: 1; border-right: 1px solid var(--line); }
  thead th:first-child { z-index: 3; background: var(--ink-2); }
  .r { text-align: right; font-variant-numeric: tabular-nums; }
  .neg { color: var(--clay); }
  figcaption { display: flex; gap: 8px; align-items: center; margin-top: 4px; font: 11px var(--sans); color: var(--text-3); }
</style>
