<script lang="ts">
  // Bars or lines, drawn as SVG with no library. Negative figures hang below the zero line.
  import { useT } from "$lib/i18n";
  const tx = useT();
  import { inr } from "$lib/currency.svelte";
  import type { Chart } from "$lib/report";

  let { chart }: { chart: Chart } = $props();
  let kind = $state<"bar" | "line">("bar");

  const COLORS = ["var(--series-in)", "var(--series-out)", "var(--sage)", "var(--brass)", "#c4a7ff", "#ff9bb3"];
  const H = 360, PAD = { l: 86, r: 16, t: 14, b: 74 };
  const band = $derived(Math.max(kind === "bar" ? chart.series.length * 16 + 18 : 46, 480 / Math.max(1, chart.labels.length)));
  const W = $derived(PAD.l + PAD.r + band * chart.labels.length);
  const all = $derived(chart.series.flatMap((s) => s.values).filter((v): v is number => v !== null));
  const step = $derived.by(() => {
    const span = Math.max(1, Math.max(0, ...all) - Math.min(0, ...all)) / 5, p = 10 ** Math.floor(Math.log10(span));
    return [1, 2, 2.5, 5, 10].map((k) => k * p).find((v) => v >= span)!;
  });
  const top = $derived(Math.max(step, Math.ceil(Math.max(0, ...all) / step) * step));
  const bottom = $derived(Math.floor(Math.min(0, ...all) / step) * step);
  const ticks = $derived(Array.from({ length: Math.round((top - bottom) / step) + 1 }, (_, i) => bottom + i * step));
  const y = (v: number) => PAD.t + ((top - v) / (top - bottom)) * (H - PAD.t - PAD.b);
  const x = (i: number) => PAD.l + i * band + band / 2;
  const barW = $derived(Math.min(26, (band - 14) / Math.max(1, chart.series.length)));
  const full = (v: number) => inr(BigInt(Math.round(v * 100)));
  const short = (v: number) => {
    const a = Math.abs(v), s = v < 0 ? "−" : "";
    return a >= 1e7 ? `${s}${+(a / 1e7).toFixed(2)} Cr` : a >= 1e5 ? `${s}${+(a / 1e5).toFixed(2)} L` : a >= 1e3 ? `${s}${+(a / 1e3).toFixed(1)}K` : `${s}${+a.toFixed(2)}`;
  };
  const clip = (s: string) => (s.length > 18 ? `${s.slice(0, 17)}…` : s);
</script>

<div class="kinds">
  <button type="button" class="btn quiet sm" aria-pressed={kind === "bar"} onclick={() => (kind = "bar")}>{tx("Bars")}</button>
  <button type="button" class="btn quiet sm" aria-pressed={kind === "line"} onclick={() => (kind = "line")}>{tx("Lines")}</button>
  <ul>{#each chart.series as s, j}<li><i style="background:{COLORS[j % COLORS.length]}"></i>{s.name}</li>{/each}</ul>
</div>
<div class="scroll">
  <svg width={W} height={H} role="img" aria-label={chart.series.map((s) => s.name).join(", ")}>
    {#each ticks as t}
      <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} stroke={t === 0 ? "var(--line-strong)" : "var(--line-soft)"} />
      <text x={PAD.l - 8} y={y(t) + 4} text-anchor="end">{short(t)}</text>
    {/each}
    {#each chart.labels as label, i}
      <text transform="translate({x(i)},{H - PAD.b + 14}) rotate(-35)" text-anchor="end"><title>{label}</title>{clip(label)}</text>
    {/each}
    {#each chart.series as s, j}
      {#if kind === "bar"}
        {#each s.values as v, i}
          {#if v !== null}
            <rect x={x(i) - (barW * chart.series.length) / 2 + j * barW} y={Math.min(y(v), y(0))} width={Math.max(1, barW - 2)} height={Math.abs(y(v) - y(0))} rx="2" fill={COLORS[j % COLORS.length]}>
              <title>{chart.labels[i]} · {s.name}: {full(v)}</title>
            </rect>
          {/if}
        {/each}
      {:else}
        <polyline fill="none" stroke={COLORS[j % COLORS.length]} stroke-width="2" points={s.values.flatMap((v, i) => (v === null ? [] : [`${x(i)},${y(v)}`])).join(" ")} />
        {#each s.values as v, i}
          {#if v !== null}<circle cx={x(i)} cy={y(v)} r="4" fill={COLORS[j % COLORS.length]}><title>{chart.labels[i]} · {s.name}: {full(v)}</title></circle>{/if}
        {/each}
      {/if}
    {/each}
  </svg>
</div>

<style>
  .kinds { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin: 4px 0 8px; }
  .kinds button[aria-pressed="true"] { border-color: var(--brass); color: var(--text); }
  ul { display: flex; flex-wrap: wrap; gap: 12px; list-style: none; margin: 0 0 0 auto; padding: 0; font-size: 12px; color: var(--text-2); }
  li { display: flex; gap: 6px; align-items: center; }
  i { width: 10px; height: 10px; border-radius: 2px; }
  .scroll { overflow-x: auto; }
  text { fill: var(--text-3); font: 11px var(--sans); }
</style>
