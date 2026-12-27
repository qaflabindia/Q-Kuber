<script lang="ts">
  import { useT } from "$lib/i18n";
  const t = useT();
  import SubledgerPage from "$lib/components/SubledgerPage.svelte";
  let { data, form } = $props();
</script>

<svelte:head><title>{t("Payables · Q-Kuber")}</title></svelte:head>

<SubledgerPage data={data} form={form as never} />
