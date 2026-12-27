<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  let { data } = $props();
</script>

<svelte:head><title>{data.module.label} · Q-Kuber</title></svelte:head>

<header class="top">
  <div class="eyebrow">{t("Finance module")}</div>
  <h1>{data.module.label}</h1>
  <p class="muted">{data.module.description}</p>
</header>

<section class="panel block">
  {#if data.module.status === "planned"}
    <p><strong>{t("Being built.")}</strong> {data.enabled ? "Your organisation has this module switched on, so its screens appear here as soon as they are released." : "This module is off for your organisation. A superuser or controller can switch it on in Organisation settings."}</p>
  {/if}
  {#if data.module.needs.length}<p class="small">Works together with {data.module.needs.join(" and ")}.</p>{/if}
  {#if data.module.register.length}<p class="small faint">Tracked as {data.module.register.join(", ")} in the requirements register.</p>{/if}
  <p class="small"><a href="/settings/organisation">{t("Organisation settings")}</a></p>
</section>

<style>
  .top { margin-bottom: 18px; }
  .top h1 { margin: 4px 0 6px; }
  .block { padding: 16px 18px; }
</style>
