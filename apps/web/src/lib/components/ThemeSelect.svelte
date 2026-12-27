<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  import { THEME_LABEL, THEME_ORDER, nextPreference, type ThemePreference } from "$lib/theme";
  import { chooseTheme, theme } from "$lib/theme.svelte";

  // Appearance, as on qli.org.in: Match system, Day or Night. "segmented" shows all three (settings
  // surfaces); "button" cycles through them in one control (the menu and signed-out pages).
  let { variant = "segmented", labelled = true }: { variant?: "segmented" | "button"; labelled?: boolean } = $props();
  const next = $derived(nextPreference(theme.preference));
  const where = $derived(theme.preference === "system" ? ` (${theme.resolved === "light" ? "day" : "night"})` : "");
</script>

{#snippet icon(p: ThemePreference)}
  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
    {#if p === "light"}
      <circle cx="12" cy="12" r="4.2" /><path d="M12 2.6v2.2M12 19.2v2.2M2.6 12h2.2M19.2 12h2.2M5.4 5.4l1.6 1.6M17 17l1.6 1.6M18.6 5.4L17 7M7 17l-1.6 1.6" stroke-linecap="round" />
    {:else if p === "dark"}
      <path d="M20 13.6A8.2 8.2 0 1 1 10.4 4a6.6 6.6 0 0 0 9.6 9.6Z" stroke-linejoin="round" />
    {:else}
      <circle cx="12" cy="12" r="8.2" /><path d="M12 3.8a8.2 8.2 0 0 1 0 16.4Z" fill="currentColor" stroke="none" />
    {/if}
  </svg>
{/snippet}

{#if variant === "segmented"}
  <div class="seg" role="radiogroup" aria-label={t("Appearance")}>
    {#each THEME_ORDER as p}
      <button type="button" role="radio" aria-checked={theme.preference === p} class:on={theme.preference === p} title={THEME_LABEL[p]} onclick={() => chooseTheme(p)}>
        {@render icon(p)}<span>{THEME_LABEL[p]}</span>
      </button>
    {/each}
  </div>
{:else}
  <button type="button" class="cycle" onclick={() => chooseTheme(next)} data-tip="Appearance: {THEME_LABEL[theme.preference]}{where}. Click for {THEME_LABEL[next].toLowerCase()}." title={labelled ? undefined : `Appearance: ${THEME_LABEL[theme.preference]}${where}`}>
    <span class="ic">{@render icon(theme.preference)}</span>
    {#if labelled}<span class="lbl">Appearance: {THEME_LABEL[theme.preference]}</span>{/if}
    <span class="sr">Appearance: {THEME_LABEL[theme.preference]}{where}. Switch to {THEME_LABEL[next].toLowerCase()}.</span>
  </button>
{/if}

<style>
  .seg { display: inline-flex; gap: 2px; padding: 4px; border-radius: 999px; border: 1px solid var(--line); background: var(--ink-1); }
  .seg button { display: inline-flex; align-items: center; gap: 8px; min-height: 36px; padding: 0 14px; border-radius: 999px; border: 1px solid transparent;
    background: none; color: var(--text-2); font: 500 12.5px var(--sans); cursor: pointer; transition: background .12s var(--ease), color .12s var(--ease); }
  .seg button:hover { color: var(--text); }
  .seg button.on { background: var(--brass-wash); color: var(--brass-2); border-color: rgb(var(--brass-rgb) / .3); }
  .cycle { display: flex; align-items: center; gap: 11px; height: 32px; width: 100%; padding: 0 10px 0 12px; border-radius: var(--r-md); border: 0; background: none;
    color: var(--text-2); font: 500 13px var(--sans); white-space: nowrap; cursor: pointer; text-align: left; }
  .cycle:hover { background: var(--ink-2); color: var(--text); }
  .ic { display: inline-flex; flex: none; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
