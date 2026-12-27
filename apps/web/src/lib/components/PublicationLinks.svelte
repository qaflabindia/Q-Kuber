<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  import { PUBLICATION_FORMATS } from "@kuber/contracts/organisation";
  let { params }: {params: Record<string,string>} = $props();
</script>
<nav class="downloads" aria-label={t("Download report")}>
  {#each PUBLICATION_FORMATS as format}
    <a class="btn quiet sm" href={"/statements/export?"+new URLSearchParams({...params,format})}>{format.toUpperCase()}</a>
  {/each}
</nav>
<style>.downloads{display:flex;flex-wrap:wrap;gap:.45rem;align-items:center}</style>
