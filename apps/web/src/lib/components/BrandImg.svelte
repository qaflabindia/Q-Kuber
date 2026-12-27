<!-- The Q-Kuber logo for the current theme: maroon on light, blue on dark (CSS follows <html data-theme>). -->
<script lang="ts">
  let { kind = "mark", size }: { kind?: "mark" | "wordmark"; size: number } = $props();
  const height = $derived(kind === "mark" ? size : undefined);
  const alt = $derived(kind === "wordmark" ? "Q-Kuber, the quantum accountant" : "");
</script>

<img class="on-light" src="/{kind}-light.png" width={size} {height} {alt} />
<img class="on-dark" src="/{kind}-dark.png" width={size} {height} {alt} />

<style>
  img { display: block; flex: none; max-width: 100%; height: auto; }
  .on-light { display: none; }
  :global(:root[data-theme="light"]) .on-light { display: block; }
  :global(:root[data-theme="light"]) .on-dark { display: none; }
</style>
