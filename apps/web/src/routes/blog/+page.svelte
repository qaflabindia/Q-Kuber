<script lang="ts">
  import BlogCards from "$lib/components/BlogCards.svelte";
  let {data} = $props();
</script>
<svelte:head><title>Q-Kuber Blog{data.p > 1 ? " · Page " + data.p : ""} | Accounting insights</title></svelte:head>
<p class="eyebrow">From the Q-Kuber community</p>
<h1>Q-Kuber Blog</h1>
<p class="intro">Accounting tips, practical guides and stories from people who use Q-Kuber.</p>
{#if data.posts.length}
  <h2 class="visually-hidden">Published articles</h2>
  <BlogCards posts={data.posts} />
{:else}
  <p class="panel pad">No articles have been published yet.</p>
{/if}
<nav class="paging" aria-label="Article pages">
  {#if data.p > 1}<a href={data.p === 2 ? "/blog" : "?p=" + (data.p - 1)}>← Newer articles</a>{/if}
  {#if data.more}<a href={"?p=" + (data.p + 1)}>Older articles →</a>{/if}
</nav>
<style>
  h1 { font-size:clamp(42px,6vw,74px); }
  .intro { font-size:18px; color:var(--text-2); margin:12px 0 40px; }
</style>
