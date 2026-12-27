<script lang="ts">
  import FinReport from "$lib/components/FinReport.svelte";
  let { data } = $props();
</script>

<FinReport {data} />
