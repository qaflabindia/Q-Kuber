<script lang="ts">
  import { iconAsset } from "$lib/icons";
  import { iconTheme } from "$lib/icons.svelte";
  let { name, size = 18, pack }: { name: string; size?: number; pack?: string } = $props();
  const asset = $derived(iconAsset(name, pack ?? iconTheme.id));
</script>

{#if asset.src}
  <img src={asset.src} width={size} height={size} alt="" aria-hidden="true" draggable="false" />
{:else}
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
    <path d={asset.path} />
  </svg>
{/if}

<style>
  svg, img { display: inline-block; vertical-align: middle; flex: none; }
  img { object-fit: contain; }
</style>
