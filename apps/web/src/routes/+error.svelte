<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  import { page } from "$app/state";
  const missing = $derived(page.status === 404);
  const paywall = $derived(page.status === 402);
</script>

<svelte:head><title>{missing ? "Page not found" : "Something went wrong"} · Q-Kuber</title></svelte:head>

<div class="oops">
  <p class="eyebrow">{page.status}</p>
  <h1>{missing ? "There is no page here" : "Something went wrong"}</h1>
  <p>{missing ? "The address may be mistyped, or the page may have moved." : page.error?.message}</p>
  <p><a class="btn" href="/" data-sveltekit-reload>{t("Go to Q-Kuber")}</a> <a class="btn quiet" href="/help">{t("Open Help")}</a>{#if paywall} <a class="btn" href="/subscribe">{t("Subscribe to Premium")}</a>{/if}</p>
</div>

<style>
  .oops { padding: clamp(48px, 12vh, 140px) clamp(20px, 6vw, 96px); max-width: 720px; }
  .oops p { color: var(--text-2); }
  .oops h1 { margin: 8px 0 12px; }
</style>
